'use strict';

require('dotenv').config();
const crypto = require('crypto');

function parseIceServers() {
  const servers = [];
  const stunRaw = process.env.STUN_URLS || 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302';
  const stunUrls = stunRaw.split(',').map((s) => s.trim()).filter(Boolean);
  if (stunUrls.length > 0) {
    servers.push({ urls: stunUrls });
  }

  const turnRaw = process.env.TURN_URLS || '';
  const turnUrls = turnRaw.split(',').map((s) => s.trim()).filter(Boolean);
  if (turnUrls.length > 0) {
    const turnConfig = { urls: turnUrls };
    if (process.env.TURN_USERNAME) turnConfig.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) turnConfig.credential = process.env.TURN_CREDENTIAL;
    servers.push(turnConfig);
  }
  return servers;
}

const isTestOrDev = process.env.NODE_ENV !== 'production';

// Ephemeral fallback secrets ONLY for local dev/test; production must set env vars
const sessionSecret = process.env.SESSION_SECRET || (isTestOrDev ? crypto.randomBytes(32).toString('hex') : '');
const ipHashSalt = process.env.IP_HASH_SALT || (isTestOrDev ? crypto.randomBytes(16).toString('hex') : '');

if (!isTestOrDev && (!sessionSecret || sessionSecret.length < 32)) {
  throw new Error('SESSION_SECRET must be set to at least 32 characters in production.');
}

module.exports = {
  port: parseInt(process.env.PORT || '3000', 10),
  nodeEnv: process.env.NODE_ENV || 'development',
  appUrl: process.env.APP_URL || 'http://localhost:3000',
  corsOrigin: process.env.CORS_ORIGIN || '*',
  sessionSecret,
  ipHashSalt,
  supabaseUrl: process.env.SUPABASE_URL || '',
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  supabaseStorageBucket: process.env.SUPABASE_STORAGE_BUCKET || 'quietroom-attachments',
  useMemoryDb: process.env.USE_MEMORY_DB === 'true' || (!process.env.SUPABASE_URL && isTestOrDev),
  iceServers: parseIceServers(),
  maxFileSizeBytes: (parseInt(process.env.MAX_FILE_SIZE_MB || '15', 10)) * 1024 * 1024,
  cleanupIntervalMs: parseInt(process.env.CLEANUP_INTERVAL_MS || '60000', 10),
  sessionTtlMs: 30 * 24 * 60 * 60 * 1000, // 30 days
  vapidPublicKey: (process.env.VAPID_PUBLIC_KEY || '').trim(),
  vapidPrivateKey: (process.env.VAPID_PRIVATE_KEY || '').trim(),
  vapidSubject: (process.env.VAPID_SUBJECT || 'mailto:admin@quietroom.app').trim(),
};
