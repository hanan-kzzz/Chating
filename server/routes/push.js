'use strict';

const express = require('express');
const { getDb } = require('../db');
const { requireSession } = require('../middleware/auth');
const { apiLimiter } = require('../middleware/rateLimit');
const { getVapidPublicKey } = require('../utils/push');

function createPushRouter() {
  const router = express.Router();

  router.get('/vapid-public-key', apiLimiter, (req, res) => {
    res.json({ publicKey: getVapidPublicKey() });
  });

  router.post('/subscribe', apiLimiter, requireSession, async (req, res, next) => {
    try {
      const { endpoint, keys } = req.body || {};
      if (!endpoint || typeof endpoint !== 'string' || !keys?.p256dh || !keys?.auth) {
        return res.status(400).json({ error: 'Invalid push subscription.' });
      }
      const db = getDb();
      await db.savePushSubscription({
        session_id: req.session.id,
        endpoint,
        p256dh: String(keys.p256dh),
        auth: String(keys.auth),
      });
      return res.status(201).json({ subscribed: true });
    } catch (err) {
      next(err);
    }
  });

  router.post('/unsubscribe', apiLimiter, requireSession, async (req, res, next) => {
    try {
      const { endpoint } = req.body || {};
      if (endpoint && typeof endpoint === 'string') {
        const db = getDb();
        await db.deletePushSubscription(endpoint);
      }
      return res.json({ unsubscribed: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}

module.exports = createPushRouter;
