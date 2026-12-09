'use strict';

const { getDb } = require('../db');
const { hashToken } = require('../utils/crypto');
const { isValidUuid, isValidBase64, sanitizeText } = require('../middleware/sanitize');
const { checkAndExpireRoom } = require('../middleware/auth');
const { sendPushToRoomParticipants } = require('../utils/push');

const ALLOWED_MSG_TYPES = new Set(['text', 'file', 'voice', 'system']);
const MAX_ACTIVE_CALL_SPEAKERS = 8;
const callStageState = new Map(); // callId -> { listeners: Map<participantId, displayName>, raisedHands: Map<participantId, displayName> }

function getOrCreateCallStage(callId) {
  let stage = callStageState.get(callId);
  if (!stage) {
    stage = { listeners: new Map(), raisedHands: new Map() };
    callStageState.set(callId, stage);
  }
  return stage;
}

function serializeCallStage(stage) {
  return {
    maxSpeakers: MAX_ACTIVE_CALL_SPEAKERS,
    listeners: Array.from(stage.listeners.entries()).map(([participantId, displayName]) => ({
      participantId,
      displayName,
    })),
    raisedHands: Array.from(stage.raisedHands.entries()).map(([participantId, displayName]) => ({
      participantId,
      displayName,
    })),
  };
}

function registerSocketHandlers(io) {
  // Authenticate every socket connection via guest session token
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token || typeof token !== 'string') {
        return next(new Error('Authentication required'));
      }
      const db = getDb();
      const session = await db.getSessionByTokenHash(hashToken(token));
      if (!session || Date.parse(session.expires_at) <= Date.now()) {
        return next(new Error('Invalid or expired session'));
      }
      socket.session = session;
      socket.joinedRooms = new Map(); // roomId -> participantId
      next();
    } catch (err) {
      next(new Error('Authentication failed'));
    }
  });

  io.on('connection', (socket) => {
    const db = getDb();

    async function getAuthorizedParticipant(roomId) {
      if (!isValidUuid(roomId)) return null;
      const room = await db.getRoomById(roomId);
      if (!room) return null;
      if (await checkAndExpireRoom(db, room)) {
        io.to(roomId).emit('room:expired', { roomId });
        return null;
      }
      const participant = await db.getParticipantByRoomAndSession(roomId, socket.session.id);
      if (!participant || participant.status !== 'active') return null;
      return { room, participant };
    }

    function findSocketsForParticipant(roomId, participantId) {
      const roomSockets = io.sockets.adapter.rooms.get(roomId);
      if (!roomSockets) return [];
      const matches = [];
      for (const sid of roomSockets) {
        const s = io.sockets.sockets.get(sid);
        if (s && s.joinedRooms && s.joinedRooms.get(roomId) === participantId) {
          matches.push(s);
        }
      }
      return matches;
    }

    // --- Join Room Channel ---
    socket.on('room:join', async ({ roomId }, ack) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) {
          return ack?.({ ok: false, error: 'Unauthorized or room expired.' });
        }
        const { room, participant } = ctx;
        await socket.join(roomId);
        socket.joinedRooms.set(roomId, participant.id);

        await db.updateParticipant(participant.id, {
          is_online: true,
          last_seen_at: new Date().toISOString(),
        });

        const participants = await db.listActiveParticipants(roomId);
        const activeCall = await db.getActiveCallSession(roomId);

        socket.to(roomId).emit('presence:update', {
          roomId,
          participantId: participant.id,
          isOnline: true,
          participant,
        });

        return ack?.({
          ok: true,
          roomId,
          participantId: participant.id,
          participants,
          activeCall,
          isLocked: room.is_locked,
        });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    // --- Send Encrypted Message ---
    socket.on('message:send', async (payload, ack) => {
      try {
        const {
          roomId,
          clientMsgId,
          messageType = 'text',
          ciphertext,
          iv,
          signature = null,
          replyToId = null,
          attachmentIds = [],
          disappearAfterSeconds = null,
        } = payload || {};

        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) return ack?.({ ok: false, error: 'Unauthorized or room expired.' });

        if (!clientMsgId || typeof clientMsgId !== 'string' || clientMsgId.length > 64) {
          return ack?.({ ok: false, error: 'Invalid clientMsgId.' });
        }
        if (!ALLOWED_MSG_TYPES.has(messageType)) {
          return ack?.({ ok: false, error: 'Invalid message type.' });
        }
        if (!isValidBase64(ciphertext, 65536) || !isValidBase64(iv, 128)) {
          return ack?.({ ok: false, error: 'Invalid encrypted payload.' });
        }
        if (replyToId && !isValidUuid(replyToId)) {
          return ack?.({ ok: false, error: 'Invalid reply target.' });
        }

        let disappearAt = null;
        if (disappearAfterSeconds !== null && disappearAfterSeconds !== undefined) {
          const secs = parseInt(disappearAfterSeconds, 10);
          if (Number.isFinite(secs) && secs >= 5 && secs <= 604800) {
            disappearAt = new Date(Date.now() + secs * 1000).toISOString();
          }
        }

        const { participant } = ctx;
        const { message, duplicate } = await db.createMessage({
          client_msg_id: clientMsgId,
          room_id: roomId,
          sender_participant_id: participant.id,
          sender_name: participant.display_name,
          sender_fingerprint: participant.key_fingerprint || null,
          message_type: messageType,
          ciphertext,
          iv,
          signature: isValidBase64(signature, 1024) ? signature : null,
          reply_to_id: replyToId || null,
          disappear_at: disappearAt,
          delivered_to: [participant.id],
          read_by: [participant.id],
        });

        const linkedAttachments = [];
        if (!duplicate && Array.isArray(attachmentIds)) {
          for (const attId of attachmentIds.slice(0, 5)) {
            if (isValidUuid(attId)) {
              const att = await db.getAttachmentById(attId);
              if (att && att.room_id === roomId && att.uploader_participant_id === participant.id) {
                const updatedAtt = await db.linkAttachmentToMessage(attId, message.id);
                if (updatedAtt) linkedAttachments.push(updatedAtt);
              }
            }
          }
        } else if (duplicate) {
          const existingAtts = await db.listAttachmentsByMessageIds([message.id]);
          linkedAttachments.push(...existingAtts);
        }

        const fullMessage = {
          ...message,
          reactions: [],
          attachments: linkedAttachments,
        };

        if (!duplicate) {
          io.to(roomId).emit('message:new', { message: fullMessage });
          sendPushToRoomParticipants(db, ctx.room, participant.id, {
            title: ctx.room.name,
            body: 'New encrypted message',
            url: '/',
            tag: `quietroom-${roomId}`,
          });
        }
        return ack?.({ ok: true, message: fullMessage, duplicate });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    // --- Edit Message ---
    socket.on('message:edit', async ({ roomId, messageId, ciphertext, iv, signature = null }, ack) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) return ack?.({ ok: false, error: 'Unauthorized.' });
        if (!isValidUuid(messageId) || !isValidBase64(ciphertext, 65536) || !isValidBase64(iv, 128)) {
          return ack?.({ ok: false, error: 'Invalid edit payload.' });
        }
        const msg = await db.getMessageById(messageId);
        if (!msg || msg.room_id !== roomId || msg.is_deleted) {
          return ack?.({ ok: false, error: 'Message not found.' });
        }
        if (msg.sender_participant_id !== ctx.participant.id) {
          return ack?.({ ok: false, error: 'You can only edit your own messages.' });
        }

        const updated = await db.updateMessage(messageId, {
          ciphertext,
          iv,
          signature: isValidBase64(signature, 1024) ? signature : msg.signature,
          is_edited: true,
          edited_at: new Date().toISOString(),
        });

        io.to(roomId).emit('message:updated', { message: updated });
        return ack?.({ ok: true, message: updated });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    // --- Delete Message ---
    socket.on('message:delete', async ({ roomId, messageId }, ack) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) return ack?.({ ok: false, error: 'Unauthorized.' });
        if (!isValidUuid(messageId)) return ack?.({ ok: false, error: 'Invalid message ID.' });

        const msg = await db.getMessageById(messageId);
        if (!msg || msg.room_id !== roomId) {
          return ack?.({ ok: false, error: 'Message not found.' });
        }
        const isOwner = ctx.participant.role === 'owner';
        if (msg.sender_participant_id !== ctx.participant.id && !isOwner) {
          return ack?.({ ok: false, error: 'Only the sender or room owner can delete this message.' });
        }

        const updated = await db.updateMessage(messageId, {
          is_deleted: true,
          ciphertext: '',
          iv: '',
          signature: null,
        });

        io.to(roomId).emit('message:deleted', { roomId, messageId, message: updated });
        return ack?.({ ok: true });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    // --- Pin / Unpin Message ---
    socket.on('message:pin', async ({ roomId, messageId, pinned }, ack) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) return ack?.({ ok: false, error: 'Unauthorized.' });
        if (!isValidUuid(messageId)) return ack?.({ ok: false, error: 'Invalid message ID.' });

        const msg = await db.getMessageById(messageId);
        if (!msg || msg.room_id !== roomId || msg.is_deleted) {
          return ack?.({ ok: false, error: 'Message not found.' });
        }

        const nextPinned = typeof pinned === 'boolean' ? pinned : !msg.is_pinned;
        const updated = await db.updateMessage(messageId, { is_pinned: nextPinned });
        io.to(roomId).emit('message:pinned', { roomId, messageId, isPinned: nextPinned, message: updated });
        return ack?.({ ok: true, isPinned: nextPinned });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    // --- Toggle Emoji Reaction ---
    socket.on('reaction:toggle', async ({ roomId, messageId, emoji }, ack) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) return ack?.({ ok: false, error: 'Unauthorized.' });
        if (!isValidUuid(messageId)) return ack?.({ ok: false, error: 'Invalid message ID.' });
        const cleanEmoji = sanitizeText(emoji, 16);
        if (!cleanEmoji) return ack?.({ ok: false, error: 'Invalid reaction.' });

        const msg = await db.getMessageById(messageId);
        if (!msg || msg.room_id !== roomId || msg.is_deleted) {
          return ack?.({ ok: false, error: 'Message not found.' });
        }

        await db.toggleReaction({
          message_id: messageId,
          room_id: roomId,
          participant_id: ctx.participant.id,
          emoji: cleanEmoji,
        });

        const reactions = await db.listReactionsByMessageIds([messageId]);
        io.to(roomId).emit('reaction:updated', { roomId, messageId, reactions });
        return ack?.({ ok: true, reactions });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    // --- Typing Indicators ---
    socket.on('typing:start', ({ roomId }) => {
      const participantId = socket.joinedRooms.get(roomId);
      if (!participantId) return;
      socket.to(roomId).emit('typing:update', { roomId, participantId, isTyping: true });
    });

    socket.on('typing:stop', ({ roomId }) => {
      const participantId = socket.joinedRooms.get(roomId);
      if (!participantId) return;
      socket.to(roomId).emit('typing:update', { roomId, participantId, isTyping: false });
    });

    // --- Delivery & Read Receipts ---
    socket.on('message:receipt', async ({ roomId, messageIds, type }) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx || !Array.isArray(messageIds) || (type !== 'delivered' && type !== 'read')) return;

        const pid = ctx.participant.id;
        const field = type === 'delivered' ? 'delivered_to' : 'read_by';
        const updatedIds = [];

        for (const mid of messageIds.slice(0, 50)) {
          if (!isValidUuid(mid)) continue;
          const msg = await db.getMessageById(mid);
          if (!msg || msg.room_id !== roomId) continue;
          const list = Array.isArray(msg[field]) ? [...msg[field]] : [];
          if (!list.includes(pid)) {
            list.push(pid);
            await db.updateMessage(mid, { [field]: list });
            updatedIds.push(mid);
          }
        }

        if (updatedIds.length > 0) {
          io.to(roomId).emit('message:receipt', {
            roomId,
            participantId: pid,
            type,
            messageIds: updatedIds,
          });
        }
      } catch (_) {}
    });

    // --- E2EE ECDH Key Exchange Relay ---
    socket.on('key-exchange:request', async ({ roomId, ecdhPublicKey, identityPublicKey, keyFingerprint }) => {
      const ctx = await getAuthorizedParticipant(roomId);
      if (!ctx) return;
      socket.to(roomId).emit('key-exchange:request', {
        roomId,
        requesterParticipantId: ctx.participant.id,
        ecdhPublicKey,
        identityPublicKey,
        keyFingerprint,
      });
    });

    socket.on('key-exchange:deliver', async ({ roomId, targetParticipantId, wrappedKey, iv, senderEcdhPublicKey }) => {
      const ctx = await getAuthorizedParticipant(roomId);
      if (!ctx || !isValidUuid(targetParticipantId)) return;
      const targets = findSocketsForParticipant(roomId, targetParticipantId);
      for (const t of targets) {
        t.emit('key-exchange:deliver', {
          roomId,
          senderParticipantId: ctx.participant.id,
          wrappedKey,
          iv,
          senderEcdhPublicKey,
        });
      }
    });

    // --- WebRTC Call Signaling ---
    socket.on('call:start', async ({ roomId, callType = 'audio' }, ack) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) return ack?.({ ok: false, error: 'Unauthorized.' });
        if (callType !== 'audio' && callType !== 'video') {
          return ack?.({ ok: false, error: 'Invalid call type.' });
        }

        let call = await db.getActiveCallSession(roomId);
        if (!call) {
          call = await db.createCallSession({
            room_id: roomId,
            initiator_participant_id: ctx.participant.id,
            call_type: callType,
            status: 'active',
            active_participants: [ctx.participant.id],
          });
          const stage = getOrCreateCallStage(call.id);
          socket.to(roomId).emit('call:incoming', {
            roomId,
            call,
            initiator: {
              id: ctx.participant.id,
              displayName: ctx.participant.display_name,
            },
          });
          sendPushToRoomParticipants(db, ctx.room, ctx.participant.id, {
            title: ctx.room.name,
            body: `Incoming ${callType} call from ${ctx.participant.display_name}`,
            url: '/',
            tag: `quietroom-call-${roomId}`,
          });
          return ack?.({ ok: true, call, role: 'speaker', stage: serializeCallStage(stage) });
        }
        const stage = getOrCreateCallStage(call.id);
        return ack?.({ ok: true, call, role: 'speaker', stage: serializeCallStage(stage) });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    socket.on('call:join', async ({ roomId, callId, mode = 'speaker' }, ack) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) return ack?.({ ok: false, error: 'Unauthorized.' });
        const call = await db.getActiveCallSession(roomId);
        if (!call || (callId && call.id !== callId)) {
          return ack?.({ ok: false, error: 'Call is no longer active.' });
        }
        const active = Array.isArray(call.active_participants) ? [...call.active_participants] : [];
        const stage = getOrCreateCallStage(call.id);
        const alreadySpeaker = active.includes(ctx.participant.id);
        const wantsListener = mode === 'listener';
        const speakerCapReached = !alreadySpeaker && active.length >= MAX_ACTIVE_CALL_SPEAKERS;
        const assignedRole = wantsListener || speakerCapReached ? 'listener' : 'speaker';
        const reason = speakerCapReached ? 'mesh_cap' : null;

        if (assignedRole === 'listener') {
          if (alreadySpeaker) {
            const nextActive = active.filter((id) => id !== ctx.participant.id);
            await db.updateCallSession(call.id, { active_participants: nextActive });
            call.active_participants = nextActive;
          }
          stage.listeners.set(ctx.participant.id, ctx.participant.display_name);
        } else {
          stage.listeners.delete(ctx.participant.id);
          if (!alreadySpeaker) {
            active.push(ctx.participant.id);
            await db.updateCallSession(call.id, { active_participants: active });
          }
          call.active_participants = active;
        }

        const serializedStage = serializeCallStage(stage);
        socket.to(roomId).emit('call:participant-joined', {
          roomId,
          callId: call.id,
          participantId: ctx.participant.id,
          displayName: ctx.participant.display_name,
          role: assignedRole,
          stage: serializedStage,
        });
        return ack?.({
          ok: true,
          call,
          role: assignedRole,
          reason,
          stage: serializedStage,
        });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    socket.on('call:hand-toggle', async ({ roomId, callId, raised }, ack) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) return ack?.({ ok: false, error: 'Unauthorized.' });
        const call = await db.getActiveCallSession(roomId);
        if (!call || (callId && call.id !== callId)) {
          return ack?.({ ok: false, error: 'Call is no longer active.' });
        }
        const stage = getOrCreateCallStage(call.id);
        const isRaised = typeof raised === 'boolean' ? raised : !stage.raisedHands.has(ctx.participant.id);
        if (isRaised) {
          stage.raisedHands.set(ctx.participant.id, ctx.participant.display_name);
        } else {
          stage.raisedHands.delete(ctx.participant.id);
        }
        const serializedStage = serializeCallStage(stage);
        io.to(roomId).emit('call:hand-updated', {
          roomId,
          callId: call.id,
          participantId: ctx.participant.id,
          displayName: ctx.participant.display_name,
          raised: isRaised,
          stage: serializedStage,
        });
        return ack?.({ ok: true, raised: isRaised, stage: serializedStage });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    socket.on('call:promote-speaker', async ({ roomId, callId, targetParticipantId }, ack) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx || !isValidUuid(targetParticipantId)) {
          return ack?.({ ok: false, error: 'Unauthorized or invalid participant.' });
        }
        const call = await db.getActiveCallSession(roomId);
        if (!call || (callId && call.id !== callId)) {
          return ack?.({ ok: false, error: 'Call is no longer active.' });
        }
        const canManageStage =
          ctx.participant.role === 'owner' || call.initiator_participant_id === ctx.participant.id;
        if (!canManageStage) {
          return ack?.({ ok: false, error: 'Only the room owner or call initiator can promote speakers.' });
        }
        const active = Array.isArray(call.active_participants) ? [...call.active_participants] : [];
        if (!active.includes(targetParticipantId) && active.length >= MAX_ACTIVE_CALL_SPEAKERS) {
          return ack?.({ ok: false, error: `Speaker limit (${MAX_ACTIVE_CALL_SPEAKERS}) reached.` });
        }
        const stage = getOrCreateCallStage(call.id);
        stage.listeners.delete(targetParticipantId);
        stage.raisedHands.delete(targetParticipantId);
        if (!active.includes(targetParticipantId)) {
          active.push(targetParticipantId);
          await db.updateCallSession(call.id, { active_participants: active });
        }
        const serializedStage = serializeCallStage(stage);
        io.to(roomId).emit('call:stage-updated', {
          roomId,
          callId: call.id,
          activeParticipants: active,
          stage: serializedStage,
        });
        for (const t of findSocketsForParticipant(roomId, targetParticipantId)) {
          t.emit('call:stage-promoted', { roomId, callId: call.id, stage: serializedStage });
        }
        return ack?.({ ok: true, stage: serializedStage });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    socket.on('call:step-down', async ({ roomId, callId }, ack) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) return ack?.({ ok: false, error: 'Unauthorized.' });
        const call = await db.getActiveCallSession(roomId);
        if (!call || (callId && call.id !== callId)) {
          return ack?.({ ok: false, error: 'Call is no longer active.' });
        }
        const active = (call.active_participants || []).filter((id) => id !== ctx.participant.id);
        await db.updateCallSession(call.id, { active_participants: active });
        const stage = getOrCreateCallStage(call.id);
        stage.listeners.set(ctx.participant.id, ctx.participant.display_name);
        stage.raisedHands.delete(ctx.participant.id);
        const serializedStage = serializeCallStage(stage);
        io.to(roomId).emit('call:stage-updated', {
          roomId,
          callId: call.id,
          activeParticipants: active,
          stage: serializedStage,
        });
        return ack?.({ ok: true, role: 'listener', stage: serializedStage });
      } catch (err) {
        return ack?.({ ok: false, error: err.message });
      }
    });

    socket.on('call:signal', async ({ roomId, toParticipantId, signal }) => {
      const ctx = await getAuthorizedParticipant(roomId);
      if (!ctx || !isValidUuid(toParticipantId) || !signal) return;
      const targets = findSocketsForParticipant(roomId, toParticipantId);
      for (const t of targets) {
        t.emit('call:signal', {
          roomId,
          fromParticipantId: ctx.participant.id,
          fromDisplayName: ctx.participant.display_name,
          signal,
        });
      }
    });

    socket.on('call:decline', async ({ roomId, callId }) => {
      const ctx = await getAuthorizedParticipant(roomId);
      if (!ctx) return;
      socket.to(roomId).emit('call:declined', {
        roomId,
        callId,
        participantId: ctx.participant.id,
        displayName: ctx.participant.display_name,
      });
    });

    socket.on('call:leave', async ({ roomId, callId }) => {
      try {
        const ctx = await getAuthorizedParticipant(roomId);
        if (!ctx) return;
        const call = await db.getActiveCallSession(roomId);
        if (!call || (callId && call.id !== callId)) return;

        const stage = getOrCreateCallStage(call.id);
        stage.listeners.delete(ctx.participant.id);
        stage.raisedHands.delete(ctx.participant.id);
        const remaining = (call.active_participants || []).filter((id) => id !== ctx.participant.id);
        if (remaining.length === 0 && stage.listeners.size === 0) {
          callStageState.delete(call.id);
          await db.updateCallSession(call.id, {
            active_participants: [],
            status: 'ended',
            ended_at: new Date().toISOString(),
          });
          io.to(roomId).emit('call:ended', { roomId, callId: call.id });
        } else {
          await db.updateCallSession(call.id, { active_participants: remaining });
          socket.to(roomId).emit('call:participant-left', {
            roomId,
            callId: call.id,
            participantId: ctx.participant.id,
            stage: serializeCallStage(stage),
          });
        }
      } catch (_) {}
    });

    // --- Disconnect Presence Cleanup ---
    socket.on('disconnect', async () => {
      try {
        for (const [roomId, participantId] of socket.joinedRooms.entries()) {
          const remaining = findSocketsForParticipant(roomId, participantId).filter((s) => s.id !== socket.id);
          if (remaining.length === 0) {
            await db.updateParticipant(participantId, {
              is_online: false,
              last_seen_at: new Date().toISOString(),
            });
            socket.to(roomId).emit('presence:update', {
              roomId,
              participantId,
              isOnline: false,
            });
          }
        }
      } catch (_) {}
    });
  });
}

module.exports = { registerSocketHandlers };
