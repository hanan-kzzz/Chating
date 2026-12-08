# QuietRoom

**Private conversations. Your space.**

QuietRoom is a private, end-to-end encrypted real-time chat and WebRTC calling Progressive Web Application (PWA) built with Node.js, Express, Socket.IO, Supabase PostgreSQL, Web Crypto API, and WebRTC.

## Features

- **Zero-Registration Guest Sessions**: Create or join rooms immediately with a display name and passcode.
- **End-to-End Encrypted Messaging**: AES-GCM-256 encryption, PBKDF2 + HKDF key derivation, ECDH P-256 key exchange, and ECDSA P-256 sender signatures.
- **Rich Real-Time Chat**: Instant messaging, replies, edits, deletions, emoji reactions, typing indicators, online/offline presence, delivery & read receipts, encrypted file/image/video/document sharing, voice messages, and in-memory decrypted message search.
- **Voice & Video Calling**: Private (1:1) and group mesh WebRTC calls with mute, camera toggle, front/rear camera switching, screen sharing, call duration, and STUN/TURN support.
- **Room Management & Safety**: Temporary (1h, 6h, 24h, 72h, custom) and permanent rooms, lock/unlock, passcode rotation, invitation management/revocation, participant removal/blocking, and abuse reporting.
- **Progressive Web App**: Installable on Android, iOS (Safari guide), and Desktop with offline app shell and light/dark themes.

## Project Structure

```
├── public/                 # Frontend HTML5, CSS3, ES Modules, PWA manifest & service worker
├── server/                 # Express API, Socket.IO handlers, Supabase/Memory DB, cleanup scheduler
├── supabase/migrations/    # PostgreSQL schema & Row Level Security (RLS) policies
├── tests/                  # Unit & multi-client integration tests
├── .env.example            # Environment variable template
├── render.yaml             # Render deployment config (persistent WebSocket backend)
├── vercel.json             # Optional Vercel static frontend proxy config
└── SECURITY.md             # Cryptographic & retention documentation
```

## Local Installation

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Configure environment**:
   Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
   - For **Supabase PostgreSQL**: Create a Supabase project, run `supabase/migrations/001_initial_schema.sql` and `supabase/migrations/002_rls_policies.sql` in the Supabase SQL Editor, create a private storage bucket named `quietroom-attachments`, and set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_ANON_KEY` in `.env` with `USE_MEMORY_DB=false`.
   - For **local testing without Supabase**: Set `USE_MEMORY_DB=true` in `.env`.

3. **Run the server**:
   ```bash
   npm start
   ```
   Open `http://localhost:3000`.

## Running Tests

```bash
npm test
```

## Deployment

### Render (Recommended Full-Stack Deployment)
Render supports persistent Node.js processes and WebSockets (`Socket.IO`) out of the box.
1. Push this repository to GitHub.
2. Create a new **Web Service** on Render (or use `render.yaml` Blueprint).
3. Set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `CORS_ORIGIN`, and optional `TURN_*` credentials.

### Vercel + Persistent Backend
Vercel Serverless Functions do not support long-lived Socket.IO WebSocket connections. To host the static frontend on Vercel, deploy the Node.js backend on Render (or Railway/Fly.io), update the destination URL in `vercel.json`, and deploy `public/` to Vercel.
