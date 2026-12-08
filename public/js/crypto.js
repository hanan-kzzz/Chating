// QuietRoom Client-Side End-to-End Encryption (Web Crypto API)
// Protocols:
// - PBKDF2-SHA256 (100,000 iterations) + HKDF-SHA256 for zero-knowledge auth/encryption key split
// - AES-GCM-256 for message, metadata, and file encryption
// - ECDH P-256 + HKDF-SHA256 for peer-to-peer room key wrapping
// - ECDSA P-256 for sender identity verification & message signatures

const DB_NAME = 'quietroom_keystore';
const DB_VERSION = 1;

function bufToBase64(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBuf(b64) {
  const normalized = b64.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
  const binary = atob(normalized + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function openKeyDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('identity')) db.createObjectStore('identity');
      if (!db.objectStoreNames.contains('roomKeys')) db.createObjectStore('roomKeys');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(storeName, key) {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(storeName, key, value) {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).put(value, key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function idbDelete(storeName, key) {
  const db = await openKeyDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    const req = tx.objectStore(storeName).delete(key);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export async function computeFingerprint(spkiBytes) {
  const digest = await crypto.subtle.digest('SHA-256', spkiBytes);
  const hex = Array.from(new Uint8Array(digest))
    .slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0').toUpperCase())
    .join('');
  return hex.match(/.{1,4}/g).join(' ');
}

/**
 * Loads or generates the device's ECDSA P-256 (identity) and ECDH P-256 (key exchange) keypairs.
 */
export async function getOrCreateDeviceKeys() {
  let stored = await idbGet('identity', 'device_keys');
  if (stored && stored.ecdsaPair && stored.ecdhPair && stored.keyFingerprint) {
    return stored;
  }

  const ecdsaPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign', 'verify']
  );

  const ecdhPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    ['deriveKey', 'deriveBits']
  );

  const identitySpki = await crypto.subtle.exportKey('spki', ecdsaPair.publicKey);
  const ecdhSpki = await crypto.subtle.exportKey('spki', ecdhPair.publicKey);

  const identityPublicKey = bufToBase64(identitySpki);
  const ecdhPublicKey = bufToBase64(ecdhSpki);
  const keyFingerprint = await computeFingerprint(identitySpki);

  stored = {
    ecdsaPair,
    ecdhPair,
    identityPublicKey,
    ecdhPublicKey,
    keyFingerprint,
  };
  await idbSet('identity', 'device_keys', stored);
  return stored;
}

export function generateSaltBase64() {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return bufToBase64(salt);
}

/**
 * Derives an authentication verifier (sent to server) and a local key-wrapping key
 * (never leaves the browser) from the room passcode and room's e2eeSalt.
 */
export async function derivePasscodeKeys(passcode, e2eeSaltBase64) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(passcode),
    'PBKDF2',
    false,
    ['deriveBits']
  );

  const saltBytes = base64ToBuf(e2eeSaltBase64);
  const masterBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: 100000,
      hash: 'SHA-256',
    },
    baseKey,
    256
  );

  const hkdfKey = await crypto.subtle.importKey('raw', masterBits, 'HKDF', false, ['deriveBits', 'deriveKey']);

  const authBits = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBytes,
      info: enc.encode('quietroom-auth-verifier-v1'),
    },
    hkdfKey,
    256
  );

  const wrapKey = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: saltBytes,
      info: enc.encode('quietroom-room-key-wrap-v1'),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  return {
    authVerifier: bufToBase64(authBits),
    wrapKey,
  };
}

export async function generateRoomKey() {
  return crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

export async function wrapRoomKey(roomKey, wrapKey) {
  const rawRoomKey = await crypto.subtle.exportKey('raw', roomKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, rawRoomKey);
  return {
    wrappedRoomKey: bufToBase64(encrypted),
    wrappedRoomKeyIv: bufToBase64(iv),
  };
}

export async function unwrapRoomKey(wrappedRoomKeyB64, ivB64, wrapKey) {
  const iv = base64ToBuf(ivB64);
  const ciphertext = base64ToBuf(wrappedRoomKeyB64);
  const raw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, wrapKey, ciphertext);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

/**
 * ECDH P-256 Peer Key Exchange: wrap roomKey for a specific peer's ECDH public key.
 */
export async function wrapRoomKeyForPeer(roomKey, myEcdhPrivateKey, peerEcdhPublicKeyB64) {
  const peerPub = await crypto.subtle.importKey(
    'spki',
    base64ToBuf(peerEcdhPublicKeyB64),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: peerPub },
    myEcdhPrivateKey,
    256
  );
  const hkdf = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  const kek = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(16),
      info: new TextEncoder().encode('quietroom-ecdh-key-exchange-v1'),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt']
  );
  return wrapRoomKey(roomKey, kek);
}

export async function unwrapRoomKeyFromPeer(wrappedB64, ivB64, myEcdhPrivateKey, senderEcdhPublicKeyB64) {
  const senderPub = await crypto.subtle.importKey(
    'spki',
    base64ToBuf(senderEcdhPublicKeyB64),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const sharedBits = await crypto.subtle.deriveBits(
    { name: 'ECDH', public: senderPub },
    myEcdhPrivateKey,
    256
  );
  const hkdf = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  const kek = await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(16),
      info: new TextEncoder().encode('quietroom-ecdh-key-exchange-v1'),
    },
    hkdf,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt']
  );
  return unwrapRoomKey(wrappedB64, ivB64, kek);
}

export async function saveRoomKey(roomId, roomKey) {
  const raw = await crypto.subtle.exportKey('raw', roomKey);
  await idbSet('roomKeys', roomId, bufToBase64(raw));
}

export async function loadRoomKey(roomId) {
  const b64 = await idbGet('roomKeys', roomId);
  if (!b64) return null;
  const raw = base64ToBuf(b64);
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export async function deleteRoomKey(roomId) {
  await idbDelete('roomKeys', roomId);
}

/**
 * Encrypts a message payload with AES-GCM-256 and signs ciphertext+iv with ECDSA P-256.
 */
export async function encryptMessage(roomKey, payloadObj, ecdsaPrivateKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(payloadObj));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, roomKey, encoded);
  const ciphertext = bufToBase64(encrypted);
  const ivB64 = bufToBase64(iv);

  let signature = null;
  if (ecdsaPrivateKey) {
    const sigInput = new TextEncoder().encode(`${ciphertext}.${ivB64}`);
    const sigBuf = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, ecdsaPrivateKey, sigInput);
    signature = bufToBase64(sigBuf);
  }
  return { ciphertext, iv: ivB64, signature };
}

export async function decryptMessage(roomKey, ciphertextB64, ivB64) {
  if (!roomKey || !ciphertextB64 || !ivB64) return null;
  const iv = base64ToBuf(ivB64);
  const ciphertext = base64ToBuf(ciphertextB64);
  const decrypted = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, roomKey, ciphertext);
  const text = new TextDecoder().decode(decrypted);
  return JSON.parse(text);
}

export async function verifyMessageSignature(identityPublicKeyB64, ciphertextB64, ivB64, signatureB64) {
  if (!identityPublicKeyB64 || !signatureB64) return false;
  try {
    const pub = await crypto.subtle.importKey(
      'spki',
      base64ToBuf(identityPublicKeyB64),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    const sigInput = new TextEncoder().encode(`${ciphertextB64}.${ivB64}`);
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pub,
      base64ToBuf(signatureB64),
      sigInput
    );
  } catch {
    return false;
  }
}

export async function encryptBytes(roomKey, arrayBuffer) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, roomKey, arrayBuffer);
  return {
    encryptedBlob: new Blob([encrypted], { type: 'application/octet-stream' }),
    iv: bufToBase64(iv),
  };
}

export async function decryptBytes(roomKey, arrayBuffer, ivB64) {
  const iv = base64ToBuf(ivB64);
  return crypto.subtle.decrypt({ name: 'AES-GCM', iv }, roomKey, arrayBuffer);
}
