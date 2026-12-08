# QuietRoom Security & Privacy Architecture

## 1. End-to-End Encryption (Messages & Files)

QuietRoom uses the browser's native **Web Crypto API** (`window.crypto.subtle`) so message plaintext and file contents never reach the server:

- **Zero-Knowledge Passcode Split**:
  1. When creating or joining a room, the browser derives 256 bits of master key material from `(passcode, e2eeSalt)` using **PBKDF2-SHA256** (100,000 iterations).
  2. Using **HKDF-SHA256**, it splits that material into two independent keys:
     - `authVerifier` (sent to the backend for `scrypt` verification).
     - `wrapKey` (stays strictly in the browser; never transmitted to the server).
- **Room Encryption Key**:
  - Each room has a 256-bit **AES-GCM** symmetric Room Key (`RK`), generated in the creator's browser.
  - `RK` is wrapped locally with `wrapKey` before storage (`wrapped_room_key`) and cached locally in **IndexedDB** (`quietroom_keystore`).
  - Online participants also exchange `RK` via **ECDH P-256 + HKDF-SHA256** key agreement.
- **Message & Attachment Encryption**:
  - Every text message, reply, edit, file blob, voice note, and file metadata is encrypted client-side with **AES-GCM-256** and a fresh 12-byte random IV.
  - Every message ciphertext + IV is signed with the sender's **ECDSA P-256** device identity key. Recipients verify the signature and can inspect each participant's SHA-256 **Identity Fingerprint**.

## 2. WebRTC Voice & Video Call Encryption (Limitations)

- **Transport Security**: WebRTC media streams use **DTLS-SRTP** (mandatory in WebRTC), encrypting audio, video, and screen shares in transit between peers.
- **Mesh Topology**: QuietRoom uses peer-to-peer WebRTC mesh connections. When peers connect directly (or via STUN), media flows directly between browsers without passing through the application server.
- **TURN Relay Limitation**: When symmetric NATs or strict firewalls require a **TURN** relay server, encrypted SRTP packets are relayed through the TURN server. While DTLS-SRTP protects against passive network eavesdropping, **True End-to-End Media Encryption over untrusted relays (SFrame / WebRTC Insertable Streams)** is not currently enabled in this version. In addition, mesh topology scales best for small-to-medium group calls (typically 2–8 active video participants).

## 3. Authentication, Passcodes & Sessions

- **No Email Required**: Guest sessions are issued as 32-byte random bearer tokens (`crypto.randomBytes(32)`). Only their **HMAC-SHA256** hash is stored in the `sessions` table.
- **Passcode Hashing**: The server hashes `authVerifier` with **Node.js `scrypt`** (`N=16384, r=8, p=1`) and a per-room 16-byte random salt, verified using `crypto.timingSafeEqual`.
- **Supabase Row Level Security (RLS)**: All 9 PostgreSQL tables have RLS enabled with explicit `USING (false)` policies for `anon` and `authenticated` roles. Only the Node.js backend (using `SUPABASE_SERVICE_ROLE_KEY` server-side) reads or writes data.

## 4. Data Retention Policy

- **Temporary Rooms**: Automatically deleted when `expires_at <= NOW()` by a periodic background cleanup job (`CLEANUP_INTERVAL_MS`, default 60s) and on-demand during room lookups/joins. Deletion cascades to participants, messages, reactions, invitations, call sessions, reports, and encrypted storage blobs.
- **Permanent Rooms**: Persist across server restarts until explicitly deleted by the room owner.
- **Guest Sessions**: Expire after 30 days and are purged automatically by the cleanup scheduler.
- **PWA Caching**: The Service Worker (`public/sw.js`) caches only the static app shell (`HTML/CSS/JS/icons`). API responses, Socket.IO traffic, and decrypted messages are never cached by the Service Worker.
