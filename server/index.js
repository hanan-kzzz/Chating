'use strict';

const http = require('http');
const path = require('path');
const express = require('express');
const compression = require('compression');
const helmet = require('helmet');
const cors = require('cors');
const { Server } = require('socket.io');

const config = require('./config');
const { getDb } = require('./db');
const { registerSocketHandlers } = require('./socket/handler');
const { startCleanupScheduler, runCleanupPass } = require('./utils/cleanup');
const createRoomsRouter = require('./routes/rooms');
const createMessagesRouter = require('./routes/messages');
const createModerationRouter = require('./routes/moderation');
const createIceRouter = require('./routes/ice');
const createPushRouter = require('./routes/push');

function createAppServer() {
  const app = express();
  app.set('trust proxy', 1);
  const server = http.createServer(app);

  const io = new Server(server, {
    cors: {
      origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(',').map((s) => s.trim()),
      methods: ['GET', 'POST', 'PATCH', 'DELETE'],
    },
    maxHttpBufferSize: 1e6, // 1 MB max socket payload (files go via /attachments)
    perMessageDeflate: { threshold: 1024 },
  });

  app.use(compression());

  // Security headers
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
          imgSrc: ["'self'", 'data:', 'blob:'],
          mediaSrc: ["'self'", 'blob:'],
          connectSrc: ["'self'", 'ws:', 'wss:'],
          fontSrc: ["'self'", 'https://fonts.gstatic.com'],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
        },
      },
      crossOriginEmbedderPolicy: false,
    })
  );

  app.use(
    cors({
      origin: config.corsOrigin === '*' ? true : config.corsOrigin.split(',').map((s) => s.trim()),
    })
  );

  app.use(express.json({ limit: '512kb' }));

  // Health check
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      mode: config.useMemoryDb ? 'memory' : 'supabase',
      timestamp: new Date().toISOString(),
    });
  });

  // API Routes
  app.use('/api/rooms', createRoomsRouter(io));
  app.use('/api/rooms', createMessagesRouter(io));
  app.use('/api/rooms', createModerationRouter(io));
  app.use('/api/ice-servers', createIceRouter());
  app.use('/api/push', createPushRouter());

  // Static Frontend (PWA)
  const publicDir = path.join(__dirname, '..', 'public');
  app.use(
    express.static(publicDir, {
      extensions: ['html'],
      maxAge: '1h',
      setHeaders: (res, filePath) => {
        if (
          filePath.endsWith('index.html') ||
          filePath.endsWith('sw.js') ||
          filePath.endsWith('.css') ||
          filePath.endsWith('.js')
        ) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    })
  );

  // SPA fallback for invite/room deep links
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  // Error handler
  app.use((err, req, res, _next) => {
    const status = err.status || 500;
    let message = config.nodeEnv === 'production' && status === 500
      ? 'Internal server error.'
      : err.message || 'Internal server error.';

    // Surface safe, actionable diagnostics for common Supabase setup issues
    const code = err.code || '';
    const rawMsg = String(err.message || '');
    if (code === '42P01' || code === 'PGRST205' || rawMsg.includes('Could not find the table')) {
      message = 'Database tables are not initialized. Please run supabase/migrations/001_initial_schema.sql in Supabase SQL Editor.';
    } else if (rawMsg.includes('Invalid API key') || rawMsg.includes('JWT') || code === 'PGRST301') {
      message = 'Supabase authentication failed. Verify SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in Render.';
    } else if (code === 'PGRST125') {
      message = 'Invalid SUPABASE_URL in Render. Set it to your base Project URL: https://<project-ref>.supabase.co (with no extra path).';
    } else if (rawMsg.includes('fetch failed') || rawMsg.includes('ENOTFOUND') || rawMsg.includes('Invalid URL')) {
      message = 'Unable to reach Supabase. Verify SUPABASE_URL in Render.';
    }

    if (status === 500) {
      console.error('[Server Error]', err);
    }
    res.status(status).json({ error: message, code: code || undefined });
  });

  registerSocketHandlers(io);

  return { app, server, io };
}

async function start() {
  const db = getDb();
  // Reset any stale online flags after server restart
  await db.setAllParticipantsOffline().catch(() => {});
  // Run initial cleanup pass
  await runCleanupPass().catch(() => {});
  const cleanupTimer = startCleanupScheduler(config.cleanupIntervalMs);

  const { server } = createAppServer();
  server.listen(config.port, () => {
    console.log(`QuietRoom server listening on http://localhost:${config.port} (db: ${config.useMemoryDb ? 'memory' : 'supabase'})`);
  });

  return { server, cleanupTimer };
}

if (require.main === module) {
  start();
}

module.exports = { createAppServer, start };
