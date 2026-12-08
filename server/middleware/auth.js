'use strict';

const { getDb } = require('../db');
const { hashToken } = require('../utils/crypto');
const { isValidUuid } = require('./sanitize');

/**
 * Extracts bearer token from Authorization header or x-session-token header.
 */
function extractToken(req) {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    return authHeader.slice(7).trim();
  }
  const custom = req.headers['x-session-token'];
  if (typeof custom === 'string' && custom.trim()) {
    return custom.trim();
  }
  return null;
}

/**
 * Middleware: Requires a valid, non-expired guest session.
 */
async function requireSession(req, res, next) {
  try {
    const token = extractToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required. No session token provided.' });
    }
    const db = getDb();
    const session = await db.getSessionByTokenHash(hashToken(token));
    if (!session) {
      return res.status(401).json({ error: 'Invalid or expired session.' });
    }
    if (Date.parse(session.expires_at) <= Date.now()) {
      return res.status(401).json({ error: 'Session has expired.' });
    }
    req.session = session;
    req.sessionToken = token;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Checks if a temporary room has expired; if so, deletes it and returns true.
 */
async function checkAndExpireRoom(db, room) {
  if (!room) return true;
  if (room.room_type === 'temporary' && room.expires_at && Date.parse(room.expires_at) <= Date.now()) {
    await db.deleteRoom(room.id);
    return true;
  }
  return false;
}

/**
 * Middleware: Requires the authenticated session to be an active participant in :roomId.
 */
async function requireRoomParticipant(req, res, next) {
  try {
    const roomId = req.params.roomId || req.body.roomId || req.query.roomId;
    if (!isValidUuid(roomId)) {
      return res.status(400).json({ error: 'Invalid room ID format.' });
    }
    const db = getDb();
    const room = await db.getRoomById(roomId);
    if (!room) {
      return res.status(404).json({ error: 'Room not found or has been deleted.' });
    }
    if (await checkAndExpireRoom(db, room)) {
      return res.status(410).json({ error: 'This temporary room has expired.' });
    }
    const participant = await db.getParticipantByRoomAndSession(room.id, req.session.id);
    if (!participant || participant.status !== 'active') {
      return res.status(403).json({
        error: participant?.status === 'blocked'
          ? 'You have been blocked from this room.'
          : 'You are not an active participant in this room.',
      });
    }
    req.room = room;
    req.participant = participant;
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Middleware: Requires the participant to be the room owner.
 */
function requireRoomOwner(req, res, next) {
  if (!req.participant || req.participant.role !== 'owner') {
    return res.status(403).json({ error: 'Only the room owner can perform this action.' });
  }
  next();
}

module.exports = {
  extractToken,
  requireSession,
  requireRoomParticipant,
  requireRoomOwner,
  checkAndExpireRoom,
};
