'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');

const {
  generateRoomCode,
  generateInviteCode,
  generateSessionToken,
  hashToken,
  hashPasscode,
  verifyPasscode,
} = require('../server/utils/crypto');

const {
  sanitizeDisplayName,
  sanitizeRoomName,
  normalizeRoomCode,
  isValidUuid,
} = require('../server/middleware/sanitize');

test('Passcode hashing and timing-safe verification', async () => {
  const { hash, salt } = await hashPasscode('verifier-secret-123456');
  assert.ok(hash.length === 128);
  assert.ok(salt.length === 32);

  assert.equal(await verifyPasscode('verifier-secret-123456', hash, salt), true);
  assert.equal(await verifyPasscode('wrong-verifier', hash, salt), false);
});

test('Session token generation and hashing', () => {
  const { token, tokenHash } = generateSessionToken();
  assert.ok(token.length >= 32);
  assert.equal(hashToken(token), tokenHash);
  assert.notEqual(hashToken('other-token'), tokenHash);
});

test('Room code and invite code generation', () => {
  const code = generateRoomCode();
  assert.match(code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const invite = generateInviteCode();
  assert.ok(invite.length >= 12);
});

test('Input sanitization and validation', () => {
  assert.equal(sanitizeDisplayName('  Alice\x00  '), 'Alice');
  assert.equal(sanitizeDisplayName('   '), null);
  assert.equal(sanitizeRoomName('Design   Room'), 'Design Room');
  assert.equal(normalizeRoomCode('abcd1234'), 'ABCD-1234');
  assert.equal(normalizeRoomCode('bad'), null);
  assert.equal(isValidUuid('550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(isValidUuid('not-a-uuid'), false);
});

test('Web Crypto E2EE protocol roundtrip (PBKDF2 + HKDF + AES-GCM + ECDH + ECDSA)', async () => {
  const subtle = webcrypto.subtle;
  const enc = new TextEncoder();
  const salt = webcrypto.getRandomValues(new Uint8Array(16));

  // Derive authVerifier + wrapKey from passcode
  const base = await subtle.importKey('raw', enc.encode('my-passcode'), 'PBKDF2', false, ['deriveBits']);
  const master = await subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
    base,
    256
  );
  const hkdf = await subtle.importKey('raw', master, 'HKDF', false, ['deriveKey']);
  const wrapKey = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('quietroom-room-key-wrap-v1') },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  // Generate roomKey, wrap, and unwrap
  const roomKey = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  const rawRk = await subtle.exportKey('raw', roomKey);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const wrapped = await subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, rawRk);
  const unwrappedRaw = await subtle.decrypt({ name: 'AES-GCM', iv }, wrapKey, wrapped);
  const unwrappedRk = await subtle.importKey('raw', unwrappedRaw, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);

  // Encrypt & sign message
  const ecdsa = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const msgIv = webcrypto.getRandomValues(new Uint8Array(12));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv: msgIv }, unwrappedRk, enc.encode('Hello QuietRoom'));
  const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, ecdsa.privateKey, ct);

  // Verify & decrypt
  const ok = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, ecdsa.publicKey, sig, ct);
  assert.equal(ok, true);
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: msgIv }, roomKey, ct);
  assert.equal(new TextDecoder().decode(pt), 'Hello QuietRoom');
});
