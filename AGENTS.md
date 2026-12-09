# AGENTS.md — QuietRoom Project Context

This file provides essential context for AI coding agents and developers working on **QuietRoom**.

---

## 1. What Is QuietRoom?

**QuietRoom** (*"Private conversations. Your space."*) is a privacy-first, end-to-end encrypted (E2EE) real-time chat and WebRTC voice/video calling Progressive Web Application (PWA).

- **No Email / Account Registration**: Users join or create rooms using ephemeral or persistent guest sessions (`displayName` + room `passcode`).
- **Zero-Knowledge Server**: Message text, file names, file bytes, and voice notes are encrypted client-side via the Web Crypto API before leaving the browser. The Node.js server and Supabase PostgreSQL database only store ciphertext, IVs, signatures, and wrapped keys.
- **Installable PWA**: Works on Desktop, Android, and iOS Safari with a network-first Service Worker (`public/sw.js`) and Web Push notifications (`web-push`).

---

## 2. Who Uses QuietRoom & Primary Use Cases

- **Privacy-conscious individuals & small groups**: Quick, temporary rooms (1h, 6h, 24h, 72h, custom) that auto-delete when expired.
- **Teams & friends needing persistent spaces**: Permanent rooms that survive server restarts until explicitly deleted by the room owner.
- **Mobile & desktop users**: Anyone needing encrypted text, view-once photos/videos/voice notes, file sharing (up to 15 MB), or peer-to-peer WebRTC voice/video calls without installing a native app.

---

## 3. Tech Stack

- **Frontend**: Vanilla HTML5, CSS3, ES Modules (`public/index.html`, `public/css/styles.css`, `public/js/*.js`) — no build step required.
- **Backend**: Node.js (`>=20`), Express.js, Socket.IO (`server/index.js`, `server/routes/*.js`, `server/socket/handler.js`).
- **Database & Storage**: Supabase PostgreSQL + Supabase Storage (`server/db/supabaseAdapter.js`), with a file-persisted/in-memory fallback (`server/db/memoryAdapter.js`) when `USE_MEMORY_DB=true`.
- **Cryptography**: Web Crypto API (`public/js/crypto.js`) + Node `crypto.scrypt` / HMAC-SHA256 (`server/utils/crypto.js`).
- **Calling**: WebRTC 1:1 and group mesh (`public/js/webrtc.js`) with STUN/TURN (`server/routes/ice.js`).
- **Hosting**: Render (`render.yaml`) for persistent WebSockets + GitHub Actions keep-alive (`.github/workflows/keep-alive.yml`).

---

## 4. Repository Map

```
├── server/
│   ├── index.js                 # Express + Socket.IO setup, helmet CSP, compression, static serving
│   ├── config.js                # Environment config (Supabase, STUN/TURN, VAPID, limits)
│   ├── db/
│   │   ├── index.js             # DB singleton (SupabaseAdapter vs MemoryAdapter)
│   │   ├── supabaseAdapter.js   # Production PostgreSQL + Storage adapter
│   │   └── memoryAdapter.js     # Local/test in-memory adapter (optional JSON persistence)
│   ├── middleware/
│   │   ├── auth.js              # Bearer session token verification, room membership & owner guards
│   │   ├── rateLimit.js         # express-rate-limit policies (api, auth, upload)
│   │   └── sanitize.js          # Input sanitization, UUID & base64 validation
│   ├── routes/
│   │   ├── rooms.js             # Lookup, create, join, list mine, update settings, delete, invites
│   │   ├── messages.js          # Message history, encrypted attachment upload/download, view-once
│   │   ├── moderation.js        # Remove/block participant, abuse reporting
│   │   ├── ice.js               # Authenticated STUN/TURN ICE server config
│   │   └── push.js              # Web Push VAPID public key & subscription endpoints
│   ├── socket/handler.js        # Real-time messaging, receipts, typing, pins, key exchange, WebRTC signaling
│   └── utils/
│       ├── crypto.js            # scrypt passcode hashing, HMAC session tokens, room/invite codes
│       ├── cleanup.js           # Periodic deletion of expired temp rooms, sessions, & disappearing msgs
│       └── push.js              # web-push notification sender (never sends plaintext)
├── public/
│   ├── index.html               # Single-page app shell
│   ├── manifest.json            # PWA manifest
│   ├── sw.js                    # Network-first Service Worker + Web Push & notificationclick handlers
│   ├── css/styles.css           # Black/white/lime-green theme, light/dark modes, mobile-first styles
│   ├── icons/                   # logo.jpg, icon.svg, icon-192.png, icon-512.png
│   └── js/
│       ├── app.js               # SPA state, routing, room management, settings, QR & Web Push wiring
│       ├── api.js               # Fetch wrapper with AbortController timeout & Bearer token
│       ├── crypto.js            # PBKDF2, HKDF, AES-GCM-256, ECDH P-256, ECDSA P-256, IndexedDB store
│       ├── socket.js            # Socket.IO client & emitWithAck helper
│       ├── chat.js              # Optimistic messaging, image compression, view-once, lightbox, voice player
│       ├── webrtc.js            # WebRTC mesh peers, ICE candidate queue, camera switch, screen share
│       ├── qr.js                # Offline SVG QR code generator
│       └── ui.js                # Lucide SVG icons, markdown/link formatter, Web Audio sound effects
├── supabase/migrations/
│   ├── 001_initial_schema.sql   # All 10 tables, indexes, triggers
│   └── 002_rls_policies.sql     # Deny-all RLS for anon/authenticated (backend uses service_role)
└── tests/
    ├── unit.test.js             # Crypto, sanitization, token & Web Crypto roundtrip tests
    └── integration.test.js      # Multi-client HTTP + Socket.IO + E2EE + View-Once + WebRTC + expiry tests
```

---

## 5. Security & Design Invariants (Do Not Break)

1. **Zero-Knowledge Passcode Split**: Client derives `PBKDF2(passcode, e2eeSalt)` → `HKDF` splits into `authVerifier` (sent to server for `scrypt`) and `wrapKey` (stays in browser to unwrap `wrapped_room_key`). **Never send raw passcodes or `wrapKey` to the server.**
2. **Never Expose Secrets**: `SUPABASE_SERVICE_ROLE_KEY`, `SESSION_SECRET`, `IP_HASH_SALT`, and `VAPID_PRIVATE_KEY` are strictly server-side.
3. **RLS Stay Locked**: Direct `anon` / `authenticated` PostgREST access is denied on all Supabase tables. All DB access goes through the Express backend.
4. **No Plaintext in Push or Logs**: Web Push payloads must only contain generic alerts (`"New encrypted message"`, `"Incoming call"`).
5. **CSP Awareness**: `helmet` CSP in `server/index.js` restricts `scriptSrc`, `styleSrc`, and `fontSrc`. Any new external font or origin must be explicitly allowed there.
6. **Service Worker Versioning**: Whenever modifying files in `public/`, bump `CACHE_NAME` in `public/sw.js` so clients update cleanly.

---

## 6. Local Development & Testing Commands

- **Run locally (no Supabase required)**:
  - PowerShell: `$env:PORT='3010'; $env:USE_MEMORY_DB='true'; node server/index.js`
  - Bash: `PORT=3010 USE_MEMORY_DB=true node server/index.js`
- **Run all tests**: `npm test` (runs `node --test tests/unit.test.js tests/integration.test.js`).
- **Design System**: Black (`#000000`), white (`#ffffff`), electric lime-green (`#8de600` dark / `#65a30d` light), `Space Grotesk` headings, `Plus Jakarta Sans` body, `JetBrains Mono` codes, Lucide SVG icons, no gradients.
