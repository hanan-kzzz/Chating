'use strict';

const { getDb } = require('../db');

/**
 * Runs a single cleanup pass: deletes expired temporary rooms and expired sessions.
 */
async function runCleanupPass() {
  const db = getDb();
  const nowIso = new Date().toISOString();
  const [expiredRooms, expiredSessions, expiredMessages] = await Promise.all([
    db.deleteExpiredRooms(nowIso),
    db.deleteExpiredSessions(nowIso),
    db.deleteExpiredMessages ? db.deleteExpiredMessages(nowIso) : Promise.resolve(0),
  ]);
  return { expiredRooms, expiredSessions, expiredMessages };
}

/**
 * Starts the periodic retention cleanup timer.
 */
function startCleanupScheduler(intervalMs) {
  const timer = setInterval(() => {
    runCleanupPass().catch((err) => {
      console.error('[Cleanup] Error during retention cleanup:', err.message);
    });
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

module.exports = { runCleanupPass, startCleanupScheduler };
