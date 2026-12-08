'use strict';

const express = require('express');
const config = require('../config');
const { requireSession } = require('../middleware/auth');
const { apiLimiter } = require('../middleware/rateLimit');

function createIceRouter() {
  const router = express.Router();

  router.get('/', apiLimiter, requireSession, (req, res) => {
    res.json({ iceServers: config.iceServers });
  });

  return router;
}

module.exports = createIceRouter;
