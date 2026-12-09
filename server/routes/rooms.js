'use strict';

const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const { getDb } = require('../db');
const {
  generateRoomCode,
  generateInviteCode,
  generateSessionToken,
  hashPasscode,
  verifyPasscode,
  hashIdentifier,
} = require('../utils/crypto');
const {
  sanitizeDisplayName,
  sanitizeRoomName,
  normalizeRoomCode,
  sanitizeText,
  isValidBase64,
  isValidUuid,
} = require('../middleware/sanitize');
const {
  requireSession,
  requireRoomParticipant,
  requireRoomOwner,
  checkAndExpireRoom,
} = require('../middleware/auth');
const { authLimiter, apiLimiter } = require('../middleware/rateLimit');

function createRoomsRouter(io) {
  const router = express.Router();

  /**
   * Helper to get or create a guest session from request or create a new one.
   */
  async function resolveOrCreateSession(req, displayName, keys = {}) {
    const db = getDb();
    const ipHash = hashIdentifier(req.ip);
    const uaHash = hashIdentifier(req.headers['user-agent'] || '');

    // Check if client already sent a valid session token
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const existingToken = authHeader.slice(7).trim();
      const { hashToken } = require('../utils/crypto');
      const existing = await db.getSessionByTokenHash(hashToken(existingToken));
      if (existing && Date.parse(existing.expires_at) > Date.now()) {
        const updated = await db.updateSession(existing.id, {
          display_name: displayName,
          identity_public_key: keys.identityPublicKey || existing.identity_public_key,
          ecdh_public_key: keys.ecdhPublicKey || existing.ecdh_public_key,
          key_fingerprint: keys.keyFingerprint || existing.key_fingerprint,
          last_seen_at: new Date().toISOString(),
        });
        return { session: updated, sessionToken: existingToken, isNew: false };
      }
    }

    const { token, tokenHash } = generateSessionToken();
    const expiresAt = new Date(Date.now() + config.sessionTtlMs).toISOString();
    const session = await db.createSession({
      token_hash: tokenHash,
      display_name: displayName,
      identity_public_key: keys.identityPublicKey || null,
      ecdh_public_key: keys.ecdhPublicKey || null,
      key_fingerprint: keys.keyFingerprint || null,
      ip_hash: ipHash,
      user_agent_hash: uaHash,
      expires_at: expiresAt,
    });
    return { session, sessionToken: token, isNew: true };
  }

  function sanitizeRoomForClient(room) {
    return {
      id: room.id,
      roomCode: room.room_code,
      name: room.name,
      roomType: room.room_type,
      e2eeSalt: room.e2ee_salt,
      wrappedRoomKey: room.wrapped_room_key,
      wrappedRoomKeyIv: room.wrapped_room_key_iv,
      maxParticipants: room.max_participants,
      isLocked: room.is_locked,
      expiresAt: room.expires_at,
      createdAt: room.created_at,
    };
  }

  /**
   * GET /api/rooms/lookup?code=XXXX-XXXX or ?invite=<code>
   * Public metadata lookup (returns e2eeSalt so client can derive authVerifier before joining).
   * Never leaks wrappedRoomKey or participant info.
   */
  router.get('/lookup', apiLimiter, async (req, res, next) => {
    try {
      const db = getDb();
      let room = null;
      let invite = null;

      if (req.query.invite) {
        const code = sanitizeText(String(req.query.invite), 64);
        invite = await db.getInvitationByCode(code);
        if (!invite || invite.is_revoked) {
          return res.status(404).json({ error: 'Invitation link is invalid or has been revoked.' });
        }
        if (invite.expires_at && Date.parse(invite.expires_at) <= Date.now()) {
          return res.status(410).json({ error: 'This invitation link has expired.' });
        }
        if (invite.max_uses !== null && invite.use_count >= invite.max_uses) {
          return res.status(410).json({ error: 'This invitation link has reached its maximum uses.' });
        }
        room = await db.getRoomById(invite.room_id);
      } else if (req.query.code) {
        const roomCode = normalizeRoomCode(String(req.query.code));
        if (!roomCode) {
          return res.status(400).json({ error: 'Invalid room ID format. Expected 8 characters (e.g. ABCD-1234).' });
        }
        room = await db.getRoomByCode(roomCode);
      } else {
        return res.status(400).json({ error: 'Room code or invitation code is required.' });
      }

      if (!room) {
        return res.status(404).json({ error: 'Room not found or has been deleted.' });
      }
      if (await checkAndExpireRoom(db, room)) {
        return res.status(410).json({ error: 'This temporary room has expired.' });
      }

      return res.json({
        roomId: room.id,
        roomCode: room.room_code,
        name: room.name,
        roomType: room.room_type,
        isLocked: room.is_locked,
        e2eeSalt: room.e2ee_salt,
        expiresAt: room.expires_at,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/rooms
   * Create a new room (temporary or permanent).
   */
  router.post('/', authLimiter, async (req, res, next) => {
    try {
      const db = getDb();
      const {
        roomName,
        displayName,
        passcodeVerifier,
        e2eeSalt,
        wrappedRoomKey,
        wrappedRoomKeyIv,
        maxParticipants = 20,
        roomType = 'temporary',
        durationMinutes = 60,
        identityPublicKey,
        ecdhPublicKey,
        keyFingerprint,
      } = req.body || {};

      const cleanRoomName = sanitizeRoomName(roomName);
      if (!cleanRoomName) {
        return res.status(400).json({ error: 'Room name must be between 1 and 80 characters.' });
      }
      const cleanDisplayName = sanitizeDisplayName(displayName);
      if (!cleanDisplayName) {
        return res.status(400).json({ error: 'Display name must be between 1 and 40 characters.' });
      }
      if (!passcodeVerifier || typeof passcodeVerifier !== 'string' || passcodeVerifier.length < 16) {
        return res.status(400).json({ error: 'Invalid passcode verifier.' });
      }
      if (!isValidBase64(e2eeSalt, 128)) {
        return res.status(400).json({ error: 'Invalid encryption salt.' });
      }
      if (wrappedRoomKey && !isValidBase64(wrappedRoomKey, 2048)) {
        return res.status(400).json({ error: 'Invalid wrapped room key.' });
      }
      if (wrappedRoomKeyIv && !isValidBase64(wrappedRoomKeyIv, 128)) {
        return res.status(400).json({ error: 'Invalid wrapped room key IV.' });
      }

      const maxP = Math.min(100, Math.max(2, parseInt(maxParticipants, 10) || 20));
      if (roomType !== 'temporary' && roomType !== 'permanent') {
        return res.status(400).json({ error: 'Room type must be temporary or permanent.' });
      }

      let expiresAt = null;
      if (roomType === 'temporary') {
        const mins = parseInt(durationMinutes, 10);
        if (!Number.isFinite(mins) || mins < 1 || mins > 43200) {
          return res.status(400).json({ error: 'Temporary room duration must be between 1 minute and 30 days.' });
        }
        expiresAt = new Date(Date.now() + mins * 60 * 1000).toISOString();
      }

      const [{ session, sessionToken }, { hash: passcodeHash, salt: passcodeSalt }] = await Promise.all([
        resolveOrCreateSession(req, cleanDisplayName, {
          identityPublicKey,
          ecdhPublicKey,
          keyFingerprint,
        }),
        hashPasscode(passcodeVerifier),
      ]);

      // Generate unique room_code
      let roomCode = generateRoomCode();
      for (let i = 0; i < 5; i++) {
        const existing = await db.getRoomByCode(roomCode);
        if (!existing) break;
        roomCode = generateRoomCode();
      }

      const room = await db.createRoom({
        room_code: roomCode,
        name: cleanRoomName,
        room_type: roomType,
        passcode_hash: passcodeHash,
        passcode_salt: passcodeSalt,
        e2ee_salt: e2eeSalt,
        wrapped_room_key: wrappedRoomKey || null,
        wrapped_room_key_iv: wrappedRoomKeyIv || null,
        max_participants: maxP,
        is_locked: false,
        owner_session_id: session.id,
        expires_at: expiresAt,
      });

      const participant = await db.upsertParticipant({
        room_id: room.id,
        session_id: session.id,
        display_name: cleanDisplayName,
        role: 'owner',
        status: 'active',
        identity_public_key: identityPublicKey || null,
        ecdh_public_key: ecdhPublicKey || null,
        key_fingerprint: keyFingerprint || null,
      });

      const defaultInvite = await db.createInvitation({
        room_id: room.id,
        created_by_participant_id: participant.id,
        invite_code: generateInviteCode(),
        max_uses: null,
        expires_at: expiresAt,
      });

      return res.status(201).json({
        sessionToken,
        sessionId: session.id,
        room: sanitizeRoomForClient(room),
        participant,
        invitation: defaultInvite,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/rooms/join
   * Join a room using roomCode or inviteCode + passcodeVerifier + displayName.
   */
  router.post('/join', authLimiter, async (req, res, next) => {
    try {
      const db = getDb();
      const {
        roomCode: rawRoomCode,
        inviteCode: rawInviteCode,
        displayName,
        passcodeVerifier,
        identityPublicKey,
        ecdhPublicKey,
        keyFingerprint,
      } = req.body || {};

      const cleanDisplayName = sanitizeDisplayName(displayName);
      if (!cleanDisplayName) {
        return res.status(400).json({ error: 'Display name must be between 1 and 40 characters.' });
      }
      if (!passcodeVerifier || typeof passcodeVerifier !== 'string') {
        return res.status(400).json({ error: 'Room passcode is required.' });
      }

      let room = null;
      let invite = null;

      if (rawInviteCode) {
        const code = sanitizeText(String(rawInviteCode), 64);
        invite = await db.getInvitationByCode(code);
        if (!invite || invite.is_revoked) {
          return res.status(404).json({ error: 'Invitation link is invalid or has been revoked.' });
        }
        if (invite.expires_at && Date.parse(invite.expires_at) <= Date.now()) {
          return res.status(410).json({ error: 'This invitation link has expired.' });
        }
        if (invite.max_uses !== null && invite.use_count >= invite.max_uses) {
          return res.status(410).json({ error: 'This invitation link has reached its maximum uses.' });
        }
        room = await db.getRoomById(invite.room_id);
      } else if (rawRoomCode) {
        const normalized = normalizeRoomCode(String(rawRoomCode));
        if (!normalized) {
          return res.status(400).json({ error: 'Invalid room ID format.' });
        }
        room = await db.getRoomByCode(normalized);
      } else {
        return res.status(400).json({ error: 'Room ID or invitation link is required.' });
      }

      if (!room) {
        return res.status(404).json({ error: 'Room not found or has been deleted.' });
      }
      if (await checkAndExpireRoom(db, room)) {
        return res.status(410).json({ error: 'This temporary room has expired.' });
      }

      const validPasscode = await verifyPasscode(passcodeVerifier, room.passcode_hash, room.passcode_salt);
      if (!validPasscode) {
        return res.status(401).json({ error: 'Incorrect room passcode.' });
      }

      const { session, sessionToken } = await resolveOrCreateSession(req, cleanDisplayName, {
        identityPublicKey,
        ecdhPublicKey,
        keyFingerprint,
      });

      const existingParticipant = await db.getParticipantByRoomAndSession(room.id, session.id);
      if (existingParticipant && existingParticipant.status === 'blocked') {
        return res.status(403).json({ error: 'You have been blocked from this room.' });
      }

      if (!existingParticipant || existingParticipant.status !== 'active') {
        if (room.is_locked) {
          return res.status(423).json({ error: 'This room is currently locked by the owner.' });
        }
        const activeParticipants = await db.listActiveParticipants(room.id);
        if (activeParticipants.length >= room.max_participants) {
          return res.status(403).json({ error: 'This room has reached its maximum participant limit.' });
        }
      }

      const participant = await db.upsertParticipant({
        room_id: room.id,
        session_id: session.id,
        display_name: cleanDisplayName,
        role: existingParticipant ? existingParticipant.role : (room.owner_session_id === session.id ? 'owner' : 'member'),
        status: 'active',
        identity_public_key: identityPublicKey || null,
        ecdh_public_key: ecdhPublicKey || null,
        key_fingerprint: keyFingerprint || null,
      });

      if (invite && !existingParticipant) {
        await db.updateInvitation(invite.id, { use_count: invite.use_count + 1 });
      }

      const participants = await db.listActiveParticipants(room.id);

      return res.json({
        sessionToken,
        sessionId: session.id,
        room: sanitizeRoomForClient(room),
        participant,
        participants,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/rooms/mine
   * List rooms the current guest session is an active participant of,
   * including encrypted last message metadata and unread count.
   */
  router.get('/mine', apiLimiter, requireSession, async (req, res, next) => {
    try {
      const db = getDb();
      const entries = await db.listRoomsForSession(req.session.id);
      const valid = [];
      await Promise.all(
        entries.map(async ({ participant, room }) => {
          if (await checkAndExpireRoom(db, room)) return;
          const [recentMsgs, activeParticipants] = await Promise.all([
            db.listMessages(room.id, { limit: 30 }),
            db.listActiveParticipants(room.id),
          ]);
          const unreadCount = recentMsgs.filter(
            (m) =>
              !m.is_deleted &&
              m.sender_participant_id !== participant.id &&
              !(Array.isArray(m.read_by) && m.read_by.includes(participant.id))
          ).length;
          const lastMessage = recentMsgs.length > 0 ? recentMsgs[recentMsgs.length - 1] : null;
          valid.push({
            room: sanitizeRoomForClient(room),
            participant,
            unreadCount,
            lastMessage,
            participantCount: activeParticipants.length,
          });
        })
      );
      valid.sort((a, b) => {
        const ta = Date.parse(a.lastMessage?.created_at || a.room.createdAt);
        const tb = Date.parse(b.lastMessage?.created_at || b.room.createdAt);
        return tb - ta;
      });
      return res.json({ rooms: valid });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/rooms/:roomId
   * Get room details, active participants, and active call session.
   */
  router.get('/:roomId', apiLimiter, requireSession, requireRoomParticipant, async (req, res, next) => {
    try {
      const db = getDb();
      const participants = await db.listActiveParticipants(req.room.id);
      const activeCall = await db.getActiveCallSession(req.room.id);
      return res.json({
        room: sanitizeRoomForClient(req.room),
        participant: req.participant,
        participants,
        activeCall,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * PATCH /api/rooms/:roomId
   * Owner updates room settings: name, passcode, lock, expiry, convert to permanent, maxParticipants.
   */
  router.patch('/:roomId', apiLimiter, requireSession, requireRoomParticipant, requireRoomOwner, async (req, res, next) => {
    try {
      const db = getDb();
      const {
        name,
        isLocked,
        maxParticipants,
        roomType,
        durationMinutes,
        passcodeVerifier,
        e2eeSalt,
        wrappedRoomKey,
        wrappedRoomKeyIv,
      } = req.body || {};

      const patch = {};

      if (name !== undefined) {
        const clean = sanitizeRoomName(name);
        if (!clean) return res.status(400).json({ error: 'Invalid room name.' });
        patch.name = clean;
      }

      if (typeof isLocked === 'boolean') {
        patch.is_locked = isLocked;
      }

      if (maxParticipants !== undefined) {
        patch.max_participants = Math.min(100, Math.max(2, parseInt(maxParticipants, 10) || req.room.max_participants));
      }

      if (roomType === 'permanent') {
        patch.room_type = 'permanent';
        patch.expires_at = null;
      } else if (roomType === 'temporary' || durationMinutes !== undefined) {
        const mins = parseInt(durationMinutes, 10);
        if (!Number.isFinite(mins) || mins < 1 || mins > 43200) {
          return res.status(400).json({ error: 'Duration must be between 1 minute and 30 days.' });
        }
        patch.room_type = 'temporary';
        patch.expires_at = new Date(Date.now() + mins * 60 * 1000).toISOString();
      }

      if (passcodeVerifier) {
        if (typeof passcodeVerifier !== 'string' || passcodeVerifier.length < 16) {
          return res.status(400).json({ error: 'Invalid passcode verifier.' });
        }
        const { hash, salt } = await hashPasscode(passcodeVerifier);
        patch.passcode_hash = hash;
        patch.passcode_salt = salt;
        if (e2eeSalt && isValidBase64(e2eeSalt, 128)) patch.e2ee_salt = e2eeSalt;
        if (wrappedRoomKey && isValidBase64(wrappedRoomKey, 2048)) patch.wrapped_room_key = wrappedRoomKey;
        if (wrappedRoomKeyIv && isValidBase64(wrappedRoomKeyIv, 128)) patch.wrapped_room_key_iv = wrappedRoomKeyIv;
      }

      const updated = await db.updateRoom(req.room.id, patch);
      const clientRoom = sanitizeRoomForClient(updated);
      if (io) {
        io.to(req.room.id).emit('room:updated', { room: clientRoom });
      }
      return res.json({ room: clientRoom });
    } catch (err) {
      next(err);
    }
  });

  /**
   * DELETE /api/rooms/:roomId
   * Owner deletes the room permanently.
   */
  router.delete('/:roomId', apiLimiter, requireSession, requireRoomParticipant, requireRoomOwner, async (req, res, next) => {
    try {
      const db = getDb();
      if (io) {
        io.to(req.room.id).emit('room:deleted', { roomId: req.room.id });
      }
      await db.deleteRoom(req.room.id);
      return res.json({ deleted: true });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/rooms/:roomId/invitations
   */
  router.get('/:roomId/invitations', apiLimiter, requireSession, requireRoomParticipant, requireRoomOwner, async (req, res, next) => {
    try {
      const db = getDb();
      const invitations = await db.listInvitations(req.room.id);
      return res.json({ invitations });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/rooms/:roomId/invitations
   */
  router.post('/:roomId/invitations', apiLimiter, requireSession, requireRoomParticipant, requireRoomOwner, async (req, res, next) => {
    try {
      const db = getDb();
      const { maxUses = null, expiresInMinutes = null } = req.body || {};
      const expiresAt = expiresInMinutes
        ? new Date(Date.now() + parseInt(expiresInMinutes, 10) * 60 * 1000).toISOString()
        : req.room.expires_at;

      const inv = await db.createInvitation({
        room_id: req.room.id,
        created_by_participant_id: req.participant.id,
        invite_code: generateInviteCode(),
        max_uses: maxUses ? Math.max(1, parseInt(maxUses, 10)) : null,
        expires_at: expiresAt,
      });
      return res.status(201).json({ invitation: inv });
    } catch (err) {
      next(err);
    }
  });

  /**
   * DELETE /api/rooms/:roomId/invitations/:inviteId
   */
  router.delete('/:roomId/invitations/:inviteId', apiLimiter, requireSession, requireRoomParticipant, requireRoomOwner, async (req, res, next) => {
    try {
      const db = getDb();
      if (!isValidUuid(req.params.inviteId)) {
        return res.status(400).json({ error: 'Invalid invitation ID.' });
      }
      const updated = await db.updateInvitation(req.params.inviteId, { is_revoked: true });
      return res.json({ invitation: updated });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = createRoomsRouter;
