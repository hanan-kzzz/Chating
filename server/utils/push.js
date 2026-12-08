'use strict';

const webpush = require('web-push');
const config = require('../config');

let vapidKeys = null;

function ensureVapidKeys() {
  if (vapidKeys) return vapidKeys;
  if (config.vapidPublicKey && config.vapidPrivateKey) {
    vapidKeys = {
      publicKey: config.vapidPublicKey,
      privateKey: config.vapidPrivateKey,
    };
  } else {
    vapidKeys = webpush.generateVAPIDKeys();
  }
  webpush.setVapidDetails(config.vapidSubject, vapidKeys.publicKey, vapidKeys.privateKey);
  return vapidKeys;
}

function getVapidPublicKey() {
  return ensureVapidKeys().publicKey;
}

/**
 * Sends a privacy-safe Web Push notification to all active participants in a room
 * except the sender (without exposing plaintext message content).
 */
async function sendPushToRoomParticipants(db, room, senderParticipantId, payload) {
  try {
    ensureVapidKeys();
    const participants = await db.listActiveParticipants(room.id);
    const recipientSessionIds = participants
      .filter((p) => p.id !== senderParticipantId)
      .map((p) => p.session_id);

    if (recipientSessionIds.length === 0) return;
    const subs = await db.listPushSubscriptionsBySessionIds(recipientSessionIds);
    if (!subs || subs.length === 0) return;

    const jsonPayload = JSON.stringify(payload);
    await Promise.all(
      subs.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            jsonPayload
          );
        } catch (err) {
          if (err.statusCode === 404 || err.statusCode === 410) {
            await db.deletePushSubscription(sub.endpoint).catch(() => {});
          }
        }
      })
    );
  } catch {
    // Non-fatal: push delivery failure should never block messaging
  }
}

module.exports = {
  getVapidPublicKey,
  sendPushToRoomParticipants,
};
