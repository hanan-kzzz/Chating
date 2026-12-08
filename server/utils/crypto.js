'use strict';

const crypto = require('crypto');
const config = require('../config');

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 };

/**
 * Generates a URL-safe random room code (e.g., "qr-7k9m-4p2x" -> 8 chars uppercase/alphanumeric).
 * Excludes ambiguous characters (0, O, I, l, 1).
 */
function generateRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += alphabet[bytes[i] % alphabet.length];
  }
  return `${code.slice(0, 4)}-${code.slice(4, 8)}`;
}

/**
 * Generates a cryptographically secure random invite code.
 */
function generateInviteCode() {
  return crypto.randomBytes(12).toString('base64url');
}

/**
 * Generates a random session token and its SHA-256 hash for DB storage.
 */
function generateSessionToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  return { token, tokenHash };
}

/**
 * Hashes a session token using HMAC-SHA256 with the server session secret.
 */
function hashToken(token) {
  return crypto.createHmac('sha256', config.sessionSecret).update(String(token)).digest('hex');
}

/**
 * Hashes a passcode verifier using Node's scrypt with a per-room random salt.
 */
function hashPasscode(verifier, salt = null) {
  return new Promise((resolve, reject) => {
    const usedSalt = salt || crypto.randomBytes(16).toString('hex');
    crypto.scrypt(String(verifier), usedSalt, 64, SCRYPT_PARAMS, (err, derivedKey) => {
      if (err) return reject(err);
      resolve({
        hash: derivedKey.toString('hex'),
        salt: usedSalt,
      });
    });
  });
}

/**
 * Timing-safe verification of a passcode verifier against stored scrypt hash & salt.
 */
async function verifyPasscode(verifier, storedHash, storedSalt) {
  if (!verifier || !storedHash || !storedSalt) return false;
  const { hash } = await hashPasscode(verifier, storedSalt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(storedHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Hashes an IP or User-Agent for privacy-preserving abuse/rate tracking.
 */
function hashIdentifier(value) {
  if (!value) return null;
  return crypto.createHmac('sha256', config.ipHashSalt).update(String(value)).digest('hex');
}

module.exports = {
  generateRoomCode,
  generateInviteCode,
  generateSessionToken,
  hashToken,
  hashPasscode,
  verifyPasscode,
  hashIdentifier,
};
