'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { webcrypto } = require('node:crypto');
const { io: ioClient } = require('socket.io-client');

process.env.NODE_ENV = 'test';
process.env.USE_MEMORY_DB = 'true';

const { createAppServer } = require('../server/index');
const { setDb, MemoryAdapter } = require('../server/db');
const { runCleanupPass } = require('../server/utils/cleanup');

const subtle = webcrypto.subtle;

async function deriveClientKeys(passcode, saltB64) {
  const enc = new TextEncoder();
  const salt = Buffer.from(saltB64, 'base64');
  const base = await subtle.importKey('raw', enc.encode(passcode), 'PBKDF2', false, ['deriveBits']);
  const master = await subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    base,
    256
  );
  const hkdf = await subtle.importKey('raw', master, 'HKDF', false, ['deriveBits', 'deriveKey']);
  const authBits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('quietroom-auth-verifier-v1') },
    hkdf,
    256
  );
  const wrapKey = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('quietroom-room-key-wrap-v1') },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  return {
    authVerifier: Buffer.from(authBits).toString('base64'),
    wrapKey,
  };
}

async function encryptText(roomKey, text) {
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv },
    roomKey,
    new TextEncoder().encode(JSON.stringify({ text, ts: Date.now() }))
  );
  return {
    ciphertext: Buffer.from(ct).toString('base64'),
    iv: Buffer.from(iv).toString('base64'),
  };
}

async function decryptText(roomKey, ciphertextB64, ivB64) {
  const pt = await subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(ivB64, 'base64') },
    roomKey,
    Buffer.from(ciphertextB64, 'base64')
  );
  return JSON.parse(new TextDecoder().decode(pt)).text;
}

function connectClient(baseUrl, token) {
  return new Promise((resolve, reject) => {
    const socket = ioClient(baseUrl, {
      auth: { token },
      transports: ['websocket'],
      forceNew: true,
    });
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve, reject) => {
    socket.emit(event, payload, (res) => {
      if (res && res.ok === false) return reject(new Error(res.error));
      resolve(res);
    });
  });
}

test('End-to-end multi-client room lifecycle, E2EE, moderation, calling, expiry & restart recovery', async () => {
  const persistFile = path.join(os.tmpdir(), `quietroom-test-${Date.now()}.json`);
  setDb(new MemoryAdapter(persistFile));

  let appCtx = createAppServer();
  await new Promise((r) => appCtx.server.listen(0, r));
  let port = appCtx.server.address().port;
  let baseUrl = `http://127.0.0.1:${port}`;

  // 1. Create a Permanent Room (Owner: Alice)
  const e2eeSalt = Buffer.from(webcrypto.getRandomValues(new Uint8Array(16))).toString('base64');
  const aliceKeys = await deriveClientKeys('secret-pass', e2eeSalt);
  const roomKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const rawRk = await subtle.exportKey('raw', roomKey);
  const wrapIv = webcrypto.getRandomValues(new Uint8Array(12));
  const wrappedRk = await subtle.encrypt({ name: 'AES-GCM', iv: wrapIv }, aliceKeys.wrapKey, rawRk);

  const createRes = await fetch(`${baseUrl}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      roomName: 'Alpha Vault',
      displayName: 'Alice',
      passcodeVerifier: aliceKeys.authVerifier,
      e2eeSalt,
      wrappedRoomKey: Buffer.from(wrappedRk).toString('base64'),
      wrappedRoomKeyIv: Buffer.from(wrapIv).toString('base64'),
      roomType: 'permanent',
      maxParticipants: 10,
    }),
  });
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  const roomId = created.room.id;
  const inviteCode = created.invitation.invite_code;

  // 2. Unauthorized access prevention
  const unauthRes = await fetch(`${baseUrl}/api/rooms/${roomId}`);
  assert.equal(unauthRes.status, 401);

  // 3. Incorrect passcode handling
  const lookupRes = await fetch(`${baseUrl}/api/rooms/lookup?invite=${inviteCode}`);
  assert.equal(lookupRes.status, 200);
  const lookup = await lookupRes.json();
  const wrongKeys = await deriveClientKeys('wrong-pass', lookup.e2eeSalt);

  const badJoinRes = await fetch(`${baseUrl}/api/rooms/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      inviteCode,
      displayName: 'Bob',
      passcodeVerifier: wrongKeys.authVerifier,
    }),
  });
  assert.equal(badJoinRes.status, 401);

  // 4. Correct join by Bob via invite code & local unwrap of RoomKey
  const bobKeys = await deriveClientKeys('secret-pass', lookup.e2eeSalt);
  const joinRes = await fetch(`${baseUrl}/api/rooms/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      inviteCode,
      displayName: 'Bob',
      passcodeVerifier: bobKeys.authVerifier,
    }),
  });
  assert.equal(joinRes.status, 200);
  const bobJoined = await joinRes.json();

  const bobRawRk = await subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(bobJoined.room.wrappedRoomKeyIv, 'base64') },
    bobKeys.wrapKey,
    Buffer.from(bobJoined.room.wrappedRoomKey, 'base64')
  );
  const bobRoomKey = await subtle.importKey('raw', bobRawRk, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);

  // 5. Connect both sockets & join room channel
  const aliceSocket = await connectClient(baseUrl, created.sessionToken);
  const bobSocket = await connectClient(baseUrl, bobJoined.sessionToken);

  await emitAck(aliceSocket, 'room:join', { roomId });
  await emitAck(bobSocket, 'room:join', { roomId });

  // 6. Real-time E2EE messaging & deduplication
  const bobReceived = new Promise((resolve) => {
    bobSocket.once('message:new', ({ message }) => resolve(message));
  });

  const encMsg = await encryptText(roomKey, 'Top secret hello!');
  const clientMsgId = 'msg-dedup-1';
  const sendAck1 = await emitAck(aliceSocket, 'message:send', {
    roomId,
    clientMsgId,
    messageType: 'text',
    ...encMsg,
  });
  assert.equal(sendAck1.duplicate, false);

  // Duplicate send with same clientMsgId must not create a second message
  const sendAck2 = await emitAck(aliceSocket, 'message:send', {
    roomId,
    clientMsgId,
    messageType: 'text',
    ...encMsg,
  });
  assert.equal(sendAck2.duplicate, true);

  const deliveredToBob = await bobReceived;
  assert.equal(await decryptText(bobRoomKey, deliveredToBob.ciphertext, deliveredToBob.iv), 'Top secret hello!');

  // 6b. Pinning & Disappearing messages
  const pinAck = await emitAck(aliceSocket, 'message:pin', {
    roomId,
    messageId: deliveredToBob.id,
    pinned: true,
  });
  assert.equal(pinAck.isPinned, true);

  const disMsg = await encryptText(roomKey, 'Ephemeral secret');
  const disAck = await emitAck(aliceSocket, 'message:send', {
    roomId,
    clientMsgId: 'msg-ephem-1',
    messageType: 'text',
    disappearAfterSeconds: 5,
    ...disMsg,
  });
  assert.ok(disAck.message.disappear_at);

  const dbInst = require('../server/db').getDb();
  await dbInst.updateMessage(disAck.message.id, { disappear_at: new Date(Date.now() - 1000).toISOString() });
  const cleanedMsgs = await runCleanupPass();
  assert.ok(cleanedMsgs.expiredMessages >= 1);

  // 7. Encrypted file attachment upload & download
  const fileBytes = Buffer.from('Encrypted image bytes test');
  const fileIv = webcrypto.getRandomValues(new Uint8Array(12));
  const encFile = await subtle.encrypt({ name: 'AES-GCM', iv: fileIv }, roomKey, fileBytes);
  const encMeta = await encryptText(roomKey, JSON.stringify({ name: 'test.png', mimeType: 'image/png' }));

  const form = new FormData();
  form.append('file', new Blob([encFile]), 'encrypted.bin');
  form.append('encryptedMetadata', encMeta.ciphertext);
  form.append('metadataIv', encMeta.iv);
  form.append('fileIv', Buffer.from(fileIv).toString('base64'));
  form.append('mimeCategory', 'image');

  const uploadRes = await fetch(`${baseUrl}/api/rooms/${roomId}/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.sessionToken}` },
    body: form,
  });
  assert.equal(uploadRes.status, 201);
  const { attachment } = await uploadRes.json();

  const dlRes = await fetch(`${baseUrl}/api/rooms/${roomId}/attachments/${attachment.id}`, {
    headers: { Authorization: `Bearer ${bobJoined.sessionToken}` },
  });
  assert.equal(dlRes.status, 200);
  const dlBuf = await dlRes.arrayBuffer();
  const decFile = await subtle.decrypt({ name: 'AES-GCM', iv: fileIv }, bobRoomKey, dlBuf);
  assert.equal(Buffer.from(decFile).toString(), 'Encrypted image bytes test');

  // 7b. View-once attachment enforcement
  const voForm = new FormData();
  voForm.append('file', new Blob([encFile]), 'encrypted.bin');
  voForm.append('encryptedMetadata', encMeta.ciphertext);
  voForm.append('metadataIv', encMeta.iv);
  voForm.append('fileIv', Buffer.from(fileIv).toString('base64'));
  voForm.append('mimeCategory', 'image');
  voForm.append('isViewOnce', 'true');

  const voUploadRes = await fetch(`${baseUrl}/api/rooms/${roomId}/attachments`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${created.sessionToken}` },
    body: voForm,
  });
  assert.equal(voUploadRes.status, 201);
  const { attachment: voAtt } = await voUploadRes.json();
  assert.equal(voAtt.is_view_once, true);

  const voDl1 = await fetch(`${baseUrl}/api/rooms/${roomId}/attachments/${voAtt.id}`, {
    headers: { Authorization: `Bearer ${bobJoined.sessionToken}` },
  });
  assert.equal(voDl1.status, 200);

  const voMark = await fetch(`${baseUrl}/api/rooms/${roomId}/attachments/${voAtt.id}/viewed`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bobJoined.sessionToken}` },
  });
  assert.equal(voMark.status, 200);

  const voDl2 = await fetch(`${baseUrl}/api/rooms/${roomId}/attachments/${voAtt.id}`, {
    headers: { Authorization: `Bearer ${bobJoined.sessionToken}` },
  });
  assert.equal(voDl2.status, 410);

  // 8. WebRTC Call Signaling
  const bobIncoming = new Promise((resolve) => {
    bobSocket.once('call:incoming', resolve);
  });
  const callStart = await emitAck(aliceSocket, 'call:start', { roomId, callType: 'video' });
  const incoming = await bobIncoming;
  assert.equal(incoming.call.id, callStart.call.id);

  const aliceSignalPromise = new Promise((resolve) => {
    aliceSocket.once('call:signal', resolve);
  });
  await emitAck(bobSocket, 'call:join', { roomId, callId: callStart.call.id });
  bobSocket.emit('call:signal', {
    roomId,
    toParticipantId: created.participant.id,
    signal: { type: 'offer', sdp: { type: 'offer', sdp: 'v=0...' } },
  });
  const sig = await aliceSignalPromise;
  assert.equal(sig.signal.type, 'offer');

  // 8b. Call Stage Mode: Step Down, Raise Hand & Promote Speaker
  const stepDownRes = await emitAck(bobSocket, 'call:step-down', {
    roomId,
    callId: callStart.call.id,
  });
  assert.equal(stepDownRes.role, 'listener');
  assert.equal(stepDownRes.stage.listeners.length, 1);

  const handUpdatedPromise = new Promise((resolve) => {
    aliceSocket.once('call:hand-updated', resolve);
  });
  const handRes = await emitAck(bobSocket, 'call:hand-toggle', {
    roomId,
    callId: callStart.call.id,
    raised: true,
  });
  assert.equal(handRes.raised, true);
  const handUpdated = await handUpdatedPromise;
  assert.equal(handUpdated.participantId, bobJoined.participant.id);
  assert.equal(handUpdated.raised, true);

  const promotedPromise = new Promise((resolve) => {
    bobSocket.once('call:stage-promoted', resolve);
  });
  const promoteRes = await emitAck(aliceSocket, 'call:promote-speaker', {
    roomId,
    callId: callStart.call.id,
    targetParticipantId: bobJoined.participant.id,
  });
  assert.equal(promoteRes.stage.listeners.length, 0);
  assert.equal(promoteRes.stage.raisedHands.length, 0);
  await promotedPromise;

  const callEndedPromise = new Promise((resolve) => {
    aliceSocket.once('call:ended', resolve);
  });
  bobSocket.emit('call:leave', { roomId, callId: callStart.call.id });
  aliceSocket.emit('call:leave', { roomId, callId: callStart.call.id });
  await callEndedPromise;

  // 9. Owner locks room -> new joiner rejected with 423
  const lockRes = await fetch(`${baseUrl}/api/rooms/${roomId}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${created.sessionToken}`,
    },
    body: JSON.stringify({ isLocked: true }),
  });
  assert.equal(lockRes.status, 200);

  const charlieKeys = await deriveClientKeys('secret-pass', lookup.e2eeSalt);
  const lockedJoin = await fetch(`${baseUrl}/api/rooms/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      roomCode: created.room.roomCode,
      displayName: 'Charlie',
      passcodeVerifier: charlieKeys.authVerifier,
    }),
  });
  assert.equal(lockedJoin.status, 423);

  // 10. Server Restart Recovery for Permanent Room
  aliceSocket.disconnect();
  bobSocket.disconnect();
  await new Promise((r) => appCtx.server.close(r));

  setDb(new MemoryAdapter(persistFile));
  appCtx = createAppServer();
  await new Promise((r) => appCtx.server.listen(0, r));
  port = appCtx.server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;

  const histRes = await fetch(`${baseUrl}/api/rooms/${roomId}/messages`, {
    headers: { Authorization: `Bearer ${bobJoined.sessionToken}` },
  });
  assert.equal(histRes.status, 200);
  const hist = await histRes.json();
  assert.equal(hist.messages.length, 1);
  assert.equal(await decryptText(bobRoomKey, hist.messages[0].ciphertext, hist.messages[0].iv), 'Top secret hello!');

  // 11. Temporary room creation & automatic expiration
  const tempRes = await fetch(`${baseUrl}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      roomName: 'Temp Room',
      displayName: 'Alice',
      passcodeVerifier: aliceKeys.authVerifier,
      e2eeSalt,
      roomType: 'temporary',
      durationMinutes: 1,
    }),
  });
  assert.equal(tempRes.status, 201);
  const tempRoom = (await tempRes.json()).room;

  // Force expiry timestamp into the past and run cleanup pass
  const db = require('../server/db').getDb();
  await db.updateRoom(tempRoom.id, { expires_at: new Date(Date.now() - 5000).toISOString() });
  const cleaned = await runCleanupPass();
  assert.equal(cleaned.expiredRooms, 1);

  const afterExpRes = await fetch(`${baseUrl}/api/rooms/lookup?code=${tempRoom.roomCode}`);
  assert.equal(afterExpRes.status, 404);

  await new Promise((r) => appCtx.server.close(r));
  fs.unlinkSync(persistFile);
});
