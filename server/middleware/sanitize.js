'use strict';

/**
 * Strips control characters, trims whitespace, and enforces max length.
 */
function sanitizeText(input, maxLength = 200) {
  if (typeof input !== 'string') return '';
  // Remove ASCII control characters except newline/tab where appropriate
  const cleaned = input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  return cleaned.slice(0, maxLength);
}

/**
 * Validates and sanitizes a display name (2..40 chars).
 */
function sanitizeDisplayName(name) {
  const cleaned = sanitizeText(name, 40).replace(/\s+/g, ' ');
  if (cleaned.length < 1 || cleaned.length > 40) return null;
  return cleaned;
}

/**
 * Validates and sanitizes a room name (1..80 chars).
 */
function sanitizeRoomName(name) {
  const cleaned = sanitizeText(name, 80).replace(/\s+/g, ' ');
  if (cleaned.length < 1 || cleaned.length > 80) return null;
  return cleaned;
}

/**
 * Normalizes a room code (e.g., "abcd1234" or "ABCD-1234" -> "ABCD-1234").
 */
function normalizeRoomCode(code) {
  if (typeof code !== 'string') return null;
  const alnum = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (alnum.length !== 8) return null;
  return `${alnum.slice(0, 4)}-${alnum.slice(4, 8)}`;
}

/**
 * Validates UUID v4 format.
 */
function isValidUuid(id) {
  return typeof id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);
}

/**
 * Validates base64 or base64url string up to maxLen.
 */
function isValidBase64(str, maxLen = 100000) {
  return typeof str === 'string' && str.length > 0 && str.length <= maxLen && /^[A-Za-z0-9+/=_-]+$/.test(str);
}

module.exports = {
  sanitizeText,
  sanitizeDisplayName,
  sanitizeRoomName,
  normalizeRoomCode,
  isValidUuid,
  isValidBase64,
};
