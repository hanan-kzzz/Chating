// QuietRoom Main Application Controller

import { apiFetch, getStoredSessionToken, setStoredSessionToken } from './api.js';
import {
  getOrCreateDeviceKeys,
  generateSaltBase64,
  derivePasscodeKeys,
  generateRoomKey,
  wrapRoomKey,
  unwrapRoomKey,
  wrapRoomKeyForPeer,
  unwrapRoomKeyFromPeer,
  saveRoomKey,
  loadRoomKey,
  deleteRoomKey,
  decryptMessage,
} from './crypto.js';
import { connectSocket, emitWithAck, getSocket } from './socket.js';
import { ChatController } from './chat.js';
import { WebRtcController } from './webrtc.js';
import { renderIcons, showToast, openModal, closeModal, initCustomSelects, escapeHtml, playNotificationChime, playJoinRoomSound, playSuccessSound, playErrorSound } from './ui.js';
import { generateQrSvg } from './qr.js';

const state = {
  deviceKeys: null,
  myRooms: [], // [{ room, participant, unread }]
  room: null,
  participant: null,
  participants: [],
  roomKey: null,
  deferredInstallPrompt: null,
  isSubmitting: false,
};

const chat = new ChatController({
  getState: () => state,
  onUnreadChange: () => renderSidebarRooms(),
});

const webrtc = new WebRtcController({
  getState: () => state,
});

// --- Theme & PWA ---
function initTheme() {
  const saved = localStorage.getItem('quietroom_theme');
  const preferred = saved || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', preferred);
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme');
  const next = current === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  localStorage.setItem('quietroom_theme', next);
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) outputArray[i] = rawData.charCodeAt(i);
  return outputArray;
}

async function subscribeToWebPush() {
  if (!getStoredSessionToken()) return;
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { publicKey } = await apiFetch('/api/push/vapid-public-key');
      if (!publicKey) return;
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
    }
    const json = sub.toJSON();
    await apiFetch('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint: json.endpoint, keys: json.keys }),
    });
  } catch {
    // ignore push subscription failures on unsupported browsers
  }
}

async function unsubscribeFromWebPush() {
  try {
    const reg = await navigator.serviceWorker?.ready;
    const sub = await reg?.pushManager?.getSubscription();
    if (sub) {
      const endpoint = sub.endpoint;
      await sub.unsubscribe();
      if (getStoredSessionToken()) {
        await apiFetch('/api/push/unsubscribe', {
          method: 'POST',
          body: JSON.stringify({ endpoint }),
        }).catch(() => {});
      }
    }
  } catch {
    // ignore
  }
}

async function showBackgroundNotification(title, body, roomId = null) {
  if (!document.hidden) return;
  if (localStorage.getItem('quietroom_push_enabled') === 'false') return;
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker?.ready;
    if (reg?.showNotification) {
      await reg.showNotification(title, {
        body,
        icon: '/icons/icon-192.png',
        badge: '/icons/icon-192.png',
        tag: roomId ? `quietroom-${roomId}` : 'quietroom-activity',
        data: { roomId },
      });
    } else {
      new Notification(title, { body, icon: '/icons/icon-192.png' });
    }
  } catch {
    // ignore notification errors
  }
}

function isIosSafari() {
  const ua = navigator.userAgent;
  return /iPad|iPhone|iPod/.test(ua) && !window.MSStream && !window.matchMedia('(display-mode: standalone)').matches;
}

function isStandalonePwa() {
  return window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
}

function initPwa() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  const installBtn = document.getElementById('btn-home-install');

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    installBtn.classList.remove('hidden');
  });

  window.addEventListener('appinstalled', () => {
    state.deferredInstallPrompt = null;
    installBtn.classList.add('hidden');
    showToast('QuietRoom installed.');
  });

  if (isIosSafari()) {
    installBtn.classList.remove('hidden');
  }

  installBtn.addEventListener('click', async () => {
    await triggerPwaInstall();
  });
}

async function triggerPwaInstall() {
  if (state.deferredInstallPrompt) {
    state.deferredInstallPrompt.prompt();
    const { outcome } = await state.deferredInstallPrompt.userChoice;
    if (outcome === 'accepted') {
      state.deferredInstallPrompt = null;
      document.getElementById('btn-home-install').classList.add('hidden');
    }
    return;
  }
  if (isIosSafari()) {
    openIosInstallGuide();
    return;
  }
  openModal(
    'Install QuietRoom App',
    `<p>QuietRoom is a Progressive Web App (PWA) and can be installed directly without an app store:</p>
     <ul style="padding-left:18px;line-height:1.7;">
       <li><strong>Chrome / Edge (Desktop):</strong> Click the install icon in the right side of the address bar, or open the browser menu and choose <strong>Install QuietRoom</strong>.</li>
       <li><strong>Android Chrome:</strong> Tap the browser menu (⋮) and select <strong>Add to Home screen</strong> or <strong>Install app</strong>.</li>
       <li><strong>iOS Safari:</strong> Tap <strong>Share</strong> then <strong>Add to Home Screen</strong>.</li>
     </ul>`
  );
}

function openIosInstallGuide() {
  openModal(
    'Install QuietRoom on iOS',
    `<p>To install QuietRoom on your iPhone or iPad:</p>
     <ol style="padding-left:18px;line-height:1.7;">
       <li>Tap the <strong>Share</strong> button in Safari's toolbar.</li>
       <li>Scroll down and tap <strong>Add to Home Screen</strong>.</li>
       <li>Tap <strong>Add</strong> in the top right corner.</li>
     </ol>`
  );
}

// --- Navigation ---
function showView(viewId) {
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  document.getElementById(viewId).classList.add('active');
}

function setButtonLoading(btn, loading) {
  btn.disabled = loading;
  btn.querySelector('.btn-spinner')?.classList.toggle('hidden', !loading);
}

// --- Connection Banner ---
function setConnectionStatus(status, text) {
  const banner = document.getElementById('connection-banner');
  const label = document.getElementById('connection-banner-text');
  if (status === 'connected') {
    banner.classList.add('hidden');
    banner.classList.remove('reconnecting');
  } else {
    banner.classList.remove('hidden');
    banner.classList.toggle('reconnecting', status === 'reconnecting');
    label.textContent = text;
  }
}

window.addEventListener('online', () => setConnectionStatus('reconnecting', 'Back online, reconnecting...'));
window.addEventListener('offline', () => setConnectionStatus('offline', 'You are offline.'));

// --- Socket Setup ---
function ensureSocketConnected() {
  if (getSocket()?.connected) return;
  connectSocket({
    onConnect: async () => {
      setConnectionStatus('connected', '');
      for (const entry of state.myRooms) {
        if (!state.room || entry.room.id !== state.room.id) {
          emitWithAck('room:join', { roomId: entry.room.id }).catch(() => {});
        }
      }
      if (state.room) {
        await joinSocketChannel(state.room.id);
      }
    },
    onDisconnect: () => {
      if (state.room) setConnectionStatus('offline', 'Disconnected. Attempting to reconnect...');
    },
    onReconnecting: () => {
      if (state.room) setConnectionStatus('reconnecting', 'Reconnecting...');
    },
    handlers: {
      'presence:update': ({ roomId, participantId, isOnline, participant }) => {
        if (state.room?.id !== roomId) return;
        const idx = state.participants.findIndex((p) => p.id === participantId);
        if (idx >= 0) {
          state.participants[idx] = { ...state.participants[idx], ...(participant || {}), is_online: isOnline };
        } else if (participant) {
          state.participants.push(participant);
        }
        renderRoomHeader();
        renderInfoPanel();
      },
      'message:new': async ({ message }) => {
        const entry = state.myRooms.find((r) => r.room.id === message.room_id);
        if (entry) {
          const rk = state.room?.id === message.room_id ? state.roomKey : await loadRoomKey(message.room_id);
          entry.lastPreview = await formatLastMessagePreview(message, rk);
          entry.lastTime = message.created_at;
        }
        if (state.room?.id === message.room_id) {
          await chat.ingestRawMessage(message, true);
          getSocket()?.emit('message:receipt', {
            roomId: message.room_id,
            messageIds: [message.id],
            type: 'delivered',
          });
          if (state.participant && message.sender_participant_id !== state.participant.id) {
            showBackgroundNotification(state.room.name, 'New encrypted message', state.room.id);
          }
        } else if (entry) {
          entry.unread = (entry.unread || 0) + 1;
          renderSidebarRooms();
          renderRecentRooms();
          if (entry.participant?.id !== message.sender_participant_id) {
            playNotificationChime();
            if (!document.hidden) {
              showToast(`New message in ${entry.room.name}`);
            } else {
              showBackgroundNotification(entry.room.name, 'New encrypted message', entry.room.id);
            }
          }
        }
      },
      'message:updated': ({ message }) => {
        if (state.room?.id === message.room_id) chat.applyMessageUpdated(message);
      },
      'message:deleted': ({ roomId, messageId }) => {
        if (state.room?.id === roomId) chat.applyMessageDeleted(messageId);
      },
      'attachment:viewed': ({ roomId, messageId, attachmentId, viewedBy }) => {
        if (state.room?.id === roomId) chat.applyAttachmentViewed({ messageId, attachmentId, viewedBy });
      },
      'message:pinned': ({ roomId, messageId, isPinned }) => {
        if (state.room?.id === roomId) chat.applyMessagePinned(messageId, isPinned);
      },
      'reaction:updated': ({ roomId, messageId, reactions }) => {
        if (state.room?.id === roomId) chat.applyReactionsUpdated(messageId, reactions);
      },
      'typing:update': ({ roomId, participantId, isTyping }) => {
        if (state.room?.id === roomId) chat.handleTypingEvent({ participantId, isTyping });
      },
      'message:receipt': ({ roomId, participantId, type, messageIds }) => {
        if (state.room?.id === roomId) chat.applyReceiptUpdate({ participantId, type, messageIds });
      },
      'room:updated': ({ room }) => {
        const entry = state.myRooms.find((r) => r.room.id === room.id);
        if (entry) entry.room = room;
        if (state.room?.id === room.id) {
          state.room = room;
          renderRoomHeader();
          renderInfoPanel();
        }
        renderSidebarRooms();
      },
      'room:deleted': async ({ roomId }) => {
        await deleteRoomKey(roomId);
        state.myRooms = state.myRooms.filter((r) => r.room.id !== roomId);
        if (state.room?.id === roomId) {
          webrtc.cleanupCall();
          state.room = null;
          showToast('This room was deleted by the owner.');
          showView('view-home');
          renderRecentRooms();
        }
        renderSidebarRooms();
      },
      'room:expired': async ({ roomId }) => {
        await deleteRoomKey(roomId);
        state.myRooms = state.myRooms.filter((r) => r.room.id !== roomId);
        if (state.room?.id === roomId) {
          webrtc.cleanupCall();
          state.room = null;
          showToast('This temporary room has expired.');
          showView('view-home');
          renderRecentRooms();
        }
        renderSidebarRooms();
      },
      'participant:removed': async ({ roomId, participantId, status }) => {
        if (state.room?.id !== roomId) return;
        if (state.participant?.id === participantId) {
          await deleteRoomKey(roomId);
          webrtc.cleanupCall();
          state.myRooms = state.myRooms.filter((r) => r.room.id !== roomId);
          state.room = null;
          showToast(status === 'blocked' ? 'You were blocked from this room.' : 'You were removed from this room.');
          showView('view-home');
        } else {
          state.participants = state.participants.filter((p) => p.id !== participantId);
          renderRoomHeader();
          renderInfoPanel();
        }
      },
      'key-exchange:request': async ({ roomId, requesterParticipantId, ecdhPublicKey }) => {
        if (state.room?.id !== roomId || !state.roomKey || !ecdhPublicKey) return;
        try {
          const { wrappedRoomKey, wrappedRoomKeyIv } = await wrapRoomKeyForPeer(
            state.roomKey,
            state.deviceKeys.ecdhPair.privateKey,
            ecdhPublicKey
          );
          getSocket()?.emit('key-exchange:deliver', {
            roomId,
            targetParticipantId: requesterParticipantId,
            wrappedKey: wrappedRoomKey,
            iv: wrappedRoomKeyIv,
            senderEcdhPublicKey: state.deviceKeys.ecdhPublicKey,
          });
        } catch {
          // ignore
        }
      },
      'key-exchange:deliver': async ({ roomId, wrappedKey, iv, senderEcdhPublicKey }) => {
        if (state.room?.id !== roomId || state.roomKey) return;
        try {
          const rk = await unwrapRoomKeyFromPeer(
            wrappedKey,
            iv,
            state.deviceKeys.ecdhPair.privateKey,
            senderEcdhPublicKey
          );
          state.roomKey = rk;
          await saveRoomKey(roomId, rk);
          await chat.redecryptAll();
        } catch {
          // ignore
        }
      },
      'call:incoming': (payload) => {
        if (state.room?.id === payload.roomId) {
          webrtc.onIncomingCall(payload);
          showBackgroundNotification(state.room.name, `Incoming ${payload.call.call_type} call from ${payload.initiator.displayName}`);
        }
      },
      'call:participant-joined': (payload) => {
        if (state.room?.id === payload.roomId) webrtc.onParticipantJoined(payload);
      },
      'call:signal': (payload) => {
        if (state.room?.id === payload.roomId) webrtc.onSignal(payload);
      },
      'call:participant-left': ({ roomId, participantId, stage }) => {
        if (state.room?.id === roomId) {
          if (stage) webrtc.stage = stage;
          webrtc.removePeer(participantId);
          webrtc.renderStageBar();
        }
      },
      'call:hand-updated': (payload) => {
        if (state.room?.id === payload.roomId) webrtc.onHandUpdated(payload);
      },
      'call:stage-updated': (payload) => {
        if (state.room?.id === payload.roomId) webrtc.onStageUpdated(payload);
      },
      'call:stage-promoted': (payload) => {
        if (state.room?.id === payload.roomId) webrtc.onStagePromoted(payload);
      },
      'call:ended': ({ roomId }) => {
        if (state.room?.id === roomId) webrtc.onCallEnded();
      },
    },
  });
}

async function joinSocketChannel(roomId) {
  try {
    const res = await emitWithAck('room:join', { roomId });
    if (res.participants) {
      state.participants = res.participants;
      renderRoomHeader();
      renderInfoPanel();
    }
    webrtc.syncActiveCallBanner(res.activeCall || null);
    if (!state.roomKey) {
      getSocket()?.emit('key-exchange:request', {
        roomId,
        ecdhPublicKey: state.deviceKeys.ecdhPublicKey,
        identityPublicKey: state.deviceKeys.identityPublicKey,
        keyFingerprint: state.deviceKeys.keyFingerprint,
      });
    }
  } catch {
    // will retry on reconnect
  }
}

function setGlobalLoading(loading) {
  document.getElementById('top-progress-bar')?.classList.toggle('hidden', !loading);
}

// --- Enter Active Room ---
async function enterRoom(roomId, preloaded = null) {
  setGlobalLoading(true);
  try {
    ensureSocketConnected();
    const data = preloaded || (await apiFetch(`/api/rooms/${roomId}`));
    state.room = data.room;
    state.participant = data.participant;
    state.participants = data.participants || [];
    state.roomKey = await loadRoomKey(roomId);

    const existing = state.myRooms.find((r) => r.room.id === roomId);
    if (existing) {
      existing.room = data.room;
      existing.participant = data.participant;
      existing.unread = 0;
    } else {
      state.myRooms.unshift({ room: data.room, participant: data.participant, unread: 0 });
    }

    showView('view-chat');
    playJoinRoomSound();
    document.getElementById('sidebar-rooms').classList.remove('open');
    renderSidebarRooms();
    renderRoomHeader();
    renderInfoPanel();

    const tasks = [chat.loadHistory(roomId)];
    if (getSocket()?.connected) {
      tasks.push(joinSocketChannel(roomId));
    }
    await Promise.all(tasks);
  } catch (err) {
    showToast(err.message || 'Unable to enter room.');
    if (err.status === 404 || err.status === 410 || err.status === 403) {
      state.myRooms = state.myRooms.filter((r) => r.room.id !== roomId);
      renderRecentRooms();
      showView('view-home');
    }
  } finally {
    setGlobalLoading(false);
  }
}

async function formatLastMessagePreview(msg, roomKey) {
  if (!msg) return 'No messages yet';
  if (msg.is_deleted) return `${msg.sender_name}: Message deleted`;
  if (msg.message_type === 'voice') return `${msg.sender_name}: Voice message`;
  if (msg.message_type === 'file') return `${msg.sender_name}: Attachment`;
  if (roomKey && msg.ciphertext && msg.iv) {
    try {
      const dec = await decryptMessage(roomKey, msg.ciphertext, msg.iv);
      if (dec?.text) return `${msg.sender_name}: ${dec.text}`;
    } catch {
      // fall through
    }
  }
  return `${msg.sender_name}: Encrypted message`;
}

function formatShortTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function renderSidebarRooms() {
  const list = document.getElementById('sidebar-room-list');
  list.innerHTML = '';
  for (const entry of state.myRooms) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `sidebar-room-item ${state.room?.id === entry.room.id ? 'active' : ''}`;
    btn.innerHTML = `
      <div class="room-item-col">
        <div class="room-item-top">
          <span class="truncate">${escapeHtml(entry.room.name)}</span>
          <span class="room-item-time">${escapeHtml(formatShortTime(entry.lastTime))}</span>
        </div>
        <div class="room-item-bottom">
          <span class="room-item-preview truncate">${escapeHtml(entry.lastPreview || entry.room.roomCode)}</span>
          ${entry.unread > 0 ? `<span class="unread-dot">${entry.unread}</span>` : ''}
        </div>
      </div>
    `;
    btn.addEventListener('click', () => enterRoom(entry.room.id));
    list.appendChild(btn);
  }
}

function renderRecentRooms() {
  const wrap = document.getElementById('home-recent-rooms');
  const list = document.getElementById('home-recent-list');
  if (state.myRooms.length === 0) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');
  list.innerHTML = '';
  for (const entry of state.myRooms) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'recent-room-btn';
    btn.innerHTML = `
      <div class="room-item-col">
        <div class="room-item-top">
          <span class="room-item-name truncate">${escapeHtml(entry.room.name)}</span>
          <span class="room-item-time">${escapeHtml(formatShortTime(entry.lastTime || entry.room.createdAt))}</span>
        </div>
        <div class="room-item-bottom">
          <span class="room-item-preview truncate">${escapeHtml(entry.lastPreview || 'No messages yet')}</span>
          <div class="room-item-badges">
            ${entry.unread > 0 ? `<span class="unread-dot">${entry.unread}</span>` : ''}
            <span class="room-item-code">${escapeHtml(entry.room.roomCode)}</span>
          </div>
        </div>
      </div>
    `;
    btn.addEventListener('click', () => enterRoom(entry.room.id));
    list.appendChild(btn);
  }
}

function renderRoomHeader() {
  if (!state.room) return;
  document.getElementById('chat-room-name').textContent = state.room.name;
  document.getElementById('chat-lock-badge').classList.toggle('hidden', !state.room.isLocked);
  const onlineCount = state.participants.filter((p) => p.is_online).length;
  const isMobile = window.innerWidth <= 768;
  const expiryText = state.room.roomType === 'permanent'
    ? 'Permanent'
    : `Expires ${new Date(state.room.expiresAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
  document.getElementById('chat-room-meta').textContent = isMobile
    ? `${onlineCount} online · ${state.participants.length} joined`
    : `${onlineCount} online · ${state.participants.length} joined · ${expiryText}`;
}

function renderInfoPanel() {
  if (!state.room || !state.participant) return;
  document.getElementById('info-room-code').textContent = state.room.roomCode;
  const infoQr = document.getElementById('info-qr-box');
  if (infoQr) {
    try {
      const joinUrl = `${window.location.origin}/?code=${encodeURIComponent(state.room.roomCode)}`;
      infoQr.innerHTML = generateQrSvg(joinUrl, 148);
    } catch {
      infoQr.innerHTML = '';
    }
  }
  document.getElementById('info-my-fingerprint').textContent = state.deviceKeys?.keyFingerprint || '';
  document.getElementById('info-participant-count').textContent = String(state.participants.length);

  const isOwner = state.participant.role === 'owner';
  document.getElementById('owner-controls').classList.toggle('hidden', !isOwner);
  document.getElementById('btn-owner-lock').textContent = state.room.isLocked ? 'Unlock Room' : 'Lock Room';
  document.getElementById('btn-owner-permanent').classList.toggle('hidden', state.room.roomType === 'permanent');

  const list = document.getElementById('info-participant-list');
  list.innerHTML = '';
  for (const p of state.participants) {
    const li = document.createElement('li');
    li.className = 'participant-item';
    const isSelf = p.id === state.participant.id;
    const label = `${escapeHtml(p.display_name)}${p.role === 'owner' ? ' (Owner)' : ''}${isSelf ? ' (You)' : ''}`;
    li.innerHTML = `
      <div class="participant-meta">
        <span class="status-dot ${p.is_online ? 'online' : ''}"></span>
        <span class="truncate">${label}</span>
      </div>
    `;
    if (!isSelf) {
      const actionsBtn = document.createElement('button');
      actionsBtn.type = 'button';
      actionsBtn.className = 'btn btn-ghost btn-sm';
      actionsBtn.textContent = 'Details';
      actionsBtn.addEventListener('click', () => openParticipantModal(p));
      li.appendChild(actionsBtn);
    }
    list.appendChild(li);
  }
}

function openParticipantModal(target) {
  const isOwner = state.participant?.role === 'owner';
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <p><strong>${escapeHtml(target.display_name)}</strong></p>
    <p class="muted-text">Identity Fingerprint:</p>
    <p><code class="fp-code">${escapeHtml(target.key_fingerprint || 'Not available')}</code></p>
    <div style="display:flex;flex-direction:column;gap:8px;margin-top:16px;">
      ${isOwner ? `
        <button id="m-remove-p" class="btn btn-secondary btn-block" type="button">Remove from Room</button>
        <button id="m-block-p" class="btn btn-danger btn-block" type="button">Block Participant</button>
      ` : ''}
      <button id="m-report-p" class="btn btn-ghost btn-block" type="button">Report Participant</button>
    </div>
  `;
  openModal('Participant Details', wrap);

  wrap.querySelector('#m-remove-p')?.addEventListener('click', async () => {
    await apiFetch(`/api/rooms/${state.room.id}/participants/${target.id}/remove`, {
      method: 'POST',
      body: JSON.stringify({ block: false }),
    });
    closeModal();
    showToast(`${target.display_name} removed.`);
  });

  wrap.querySelector('#m-block-p')?.addEventListener('click', async () => {
    await apiFetch(`/api/rooms/${state.room.id}/participants/${target.id}/remove`, {
      method: 'POST',
      body: JSON.stringify({ block: true }),
    });
    closeModal();
    showToast(`${target.display_name} blocked.`);
  });

  wrap.querySelector('#m-report-p')?.addEventListener('click', () => openReportModal(target));
}

function openReportModal(target) {
  const wrap = document.createElement('form');
  wrap.innerHTML = `
    <div class="field">
      <label for="rep-reason">Reason</label>
      <input id="rep-reason" type="text" required placeholder="e.g. Harassment, spam, unauthorized access" maxlength="64" />
    </div>
    <div class="field">
      <label for="rep-details">Details (optional)</label>
      <textarea id="rep-details" rows="3" maxlength="500"></textarea>
    </div>
    <button class="btn btn-danger btn-block" type="submit">Submit Report</button>
  `;
  wrap.addEventListener('submit', async (e) => {
    e.preventDefault();
    const reason = wrap.querySelector('#rep-reason').value.trim();
    const details = wrap.querySelector('#rep-details').value.trim();
    if (!reason) return;
    await apiFetch(`/api/rooms/${state.room.id}/reports`, {
      method: 'POST',
      body: JSON.stringify({ reportedParticipantId: target.id, reason, details }),
    });
    closeModal();
    showToast('Report submitted.');
  });
  openModal(`Report ${target.display_name}`, wrap);
}

const FIXED_NAME_KEY = 'quietroom_fixed_name';

function getFixedDisplayName() {
  return (localStorage.getItem(FIXED_NAME_KEY) || '').trim();
}

function setFixedDisplayName(name) {
  const clean = (name || '').trim().slice(0, 40);
  if (clean) {
    localStorage.setItem(FIXED_NAME_KEY, clean);
  } else {
    localStorage.removeItem(FIXED_NAME_KEY);
  }
  applyFixedDisplayName();
}

function applyFixedDisplayName() {
  const fixed = getFixedDisplayName();
  const createInput = document.getElementById('create-display-name');
  const joinInput = document.getElementById('join-display-name');
  const createCheck = document.getElementById('create-fix-name');
  const joinCheck = document.getElementById('join-fix-name');

  if (createInput && fixed) createInput.value = fixed;
  if (joinInput && fixed) joinInput.value = fixed;
  if (createCheck) createCheck.checked = Boolean(fixed);
  if (joinCheck) joinCheck.checked = Boolean(fixed);
}

// --- Create Room Flow ---
function initCreateRoom() {
  const form = document.getElementById('form-create-room');
  const errEl = document.getElementById('create-error');
  const submitBtn = document.getElementById('btn-submit-create');
  const successModal = document.getElementById('create-success-modal');
  let createdRoomId = null;
  let createdRoomMeta = null;

  function closeCreateSuccessModal() {
    successModal.classList.add('hidden');
    createdRoomMeta = null;
    createdRoomId = null;
  }

  initCustomSelects((id, val) => {
    if (id === 'select-room-type') {
      document.getElementById('create-expiry-group').classList.toggle('hidden', val === 'permanent');
      if (val === 'permanent') document.getElementById('create-custom-duration-group').classList.add('hidden');
    } else if (id === 'select-room-expiry') {
      document.getElementById('create-custom-duration-group').classList.toggle('hidden', val !== 'custom');
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.isSubmitting) return;
    errEl.classList.add('hidden');

    const roomName = document.getElementById('create-room-name').value.trim();
    const displayName = document.getElementById('create-display-name').value.trim();
    const passcode = document.getElementById('create-passcode').value;
    const maxParticipants = parseInt(document.getElementById('create-max-participants').value, 10) || 20;
    const roomType = document.getElementById('select-room-type').getAttribute('data-value');
    const expiryVal = document.getElementById('select-room-expiry').getAttribute('data-value');
    const durationMinutes = expiryVal === 'custom'
      ? parseInt(document.getElementById('create-custom-minutes').value, 10)
      : parseInt(expiryVal, 10);

    if (!roomName || !displayName || passcode.length < 4) {
      errEl.textContent = 'Please provide a room name, display name, and a passcode (4+ characters).';
      errEl.classList.remove('hidden');
      return;
    }

    state.isSubmitting = true;
    setButtonLoading(submitBtn, true);

    try {
      const e2eeSalt = generateSaltBase64();
      const { authVerifier, wrapKey } = await derivePasscodeKeys(passcode, e2eeSalt);
      const roomKey = await generateRoomKey();
      const { wrappedRoomKey, wrappedRoomKeyIv } = await wrapRoomKey(roomKey, wrapKey);

      const res = await apiFetch('/api/rooms', {
        method: 'POST',
        body: JSON.stringify({
          roomName,
          displayName,
          passcodeVerifier: authVerifier,
          e2eeSalt,
          wrappedRoomKey,
          wrappedRoomKeyIv,
          maxParticipants,
          roomType,
          durationMinutes,
          identityPublicKey: state.deviceKeys.identityPublicKey,
          ecdhPublicKey: state.deviceKeys.ecdhPublicKey,
          keyFingerprint: state.deviceKeys.keyFingerprint,
        }),
      });

      setStoredSessionToken(res.sessionToken);
      await saveRoomKey(res.room.id, roomKey);
      createdRoomId = res.room.id;

      const inviteUrl = `${window.location.origin}/?invite=${res.invitation.invite_code}`;
      createdRoomMeta = {
        name: res.room.name,
        roomCode: res.room.roomCode,
        inviteUrl,
        passcode,
      };
      document.getElementById('created-room-code').textContent = res.room.roomCode;
      document.getElementById('created-invite-link').textContent = inviteUrl;
      const pwEl = document.getElementById('created-room-passcode');
      pwEl.textContent = '•'.repeat(Math.min(12, passcode.length));
      pwEl.setAttribute('data-masked', 'true');
      const qrBox = document.getElementById('created-qr-box');
      if (qrBox) {
        try {
          qrBox.innerHTML = generateQrSvg(inviteUrl, 160);
        } catch {
          qrBox.innerHTML = '';
        }
      }

      if (document.getElementById('create-fix-name')?.checked) {
        setFixedDisplayName(displayName);
      } else if (getFixedDisplayName()) {
        setFixedDisplayName('');
      }

      form.reset();
      applyFixedDisplayName();
      await enterRoom(createdRoomId);
      successModal.classList.remove('hidden');
      playSuccessSound();
    } catch (err) {
      playErrorSound();
      errEl.textContent = err.message || 'Failed to create room.';
      errEl.classList.remove('hidden');
    } finally {
      state.isSubmitting = false;
      setButtonLoading(submitBtn, false);
    }
  });

  document.getElementById('btn-copy-room-code').addEventListener('click', () => {
    navigator.clipboard.writeText(document.getElementById('created-room-code').textContent);
    showToast('Room ID copied.');
  });
  document.getElementById('btn-copy-invite-link').addEventListener('click', () => {
    navigator.clipboard.writeText(document.getElementById('created-invite-link').textContent);
    showToast('Invitation link copied.');
  });
  document.getElementById('btn-toggle-created-pw').addEventListener('click', () => {
    if (!createdRoomMeta) return;
    const pwEl = document.getElementById('created-room-passcode');
    const masked = pwEl.getAttribute('data-masked') === 'true';
    pwEl.textContent = masked ? createdRoomMeta.passcode : '•'.repeat(Math.min(12, createdRoomMeta.passcode.length));
    pwEl.setAttribute('data-masked', String(!masked));
    const iconEl = document.querySelector('#btn-toggle-created-pw .icon');
    iconEl?.setAttribute('data-icon', masked ? 'eye-off' : 'eye');
    renderIcons(document.getElementById('btn-toggle-created-pw'));
  });
  document.getElementById('btn-copy-created-pw').addEventListener('click', () => {
    if (!createdRoomMeta) return;
    navigator.clipboard.writeText(createdRoomMeta.passcode);
    showToast('Passcode copied.');
  });
  document.getElementById('btn-share-created-room').addEventListener('click', async () => {
    if (!createdRoomMeta) return;
    const shareText = `Join "${createdRoomMeta.name}" on QuietRoom\nRoom ID: ${createdRoomMeta.roomCode}\nPasscode: ${createdRoomMeta.passcode}\nLink: ${createdRoomMeta.inviteUrl}`;
    if (navigator.share) {
      try {
        await navigator.share({
          title: `Join ${createdRoomMeta.name} on QuietRoom`,
          text: shareText,
          url: createdRoomMeta.inviteUrl,
        });
        return;
      } catch {
        // user cancelled or unsupported -> fallback to clipboard
      }
    }
    await navigator.clipboard.writeText(shareText);
    showToast('Invite link & passcode copied to clipboard.');
  });
  document.getElementById('btn-enter-created-room').addEventListener('click', closeCreateSuccessModal);
  document.getElementById('btn-close-create-modal').addEventListener('click', closeCreateSuccessModal);
  successModal.addEventListener('click', (e) => {
    if (e.target === successModal) closeCreateSuccessModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !successModal.classList.contains('hidden')) {
      closeCreateSuccessModal();
    }
  });
}

// --- Join Room Flow ---
function parseRoomOrInviteInput(raw) {
  const trimmed = raw.trim();
  try {
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      const url = new URL(trimmed);
      const inv = url.searchParams.get('invite');
      if (inv) return { inviteCode: inv };
      const code = url.searchParams.get('code');
      if (code) return { roomCode: code };
    }
  } catch {
    // not a URL
  }
  if (/^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$/.test(trimmed)) {
    return { roomCode: trimmed };
  }
  return { inviteCode: trimmed };
}

function initJoinRoom() {
  const form = document.getElementById('form-join-room');
  const errEl = document.getElementById('join-error');
  const submitBtn = document.getElementById('btn-submit-join');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.isSubmitting) return;
    errEl.classList.add('hidden');

    const rawInput = document.getElementById('join-room-input').value.trim();
    const displayName = document.getElementById('join-display-name').value.trim();
    const passcode = document.getElementById('join-passcode').value;

    if (!rawInput || !displayName || !passcode) {
      errEl.textContent = 'All fields are required.';
      errEl.classList.remove('hidden');
      return;
    }

    state.isSubmitting = true;
    setButtonLoading(submitBtn, true);

    try {
      const parsed = parseRoomOrInviteInput(rawInput);
      const lookupQuery = parsed.inviteCode
        ? `invite=${encodeURIComponent(parsed.inviteCode)}`
        : `code=${encodeURIComponent(parsed.roomCode)}`;
      const meta = await apiFetch(`/api/rooms/lookup?${lookupQuery}`);

      const { authVerifier, wrapKey } = await derivePasscodeKeys(passcode, meta.e2eeSalt);

      const res = await apiFetch('/api/rooms/join', {
        method: 'POST',
        body: JSON.stringify({
          ...parsed,
          displayName,
          passcodeVerifier: authVerifier,
          identityPublicKey: state.deviceKeys.identityPublicKey,
          ecdhPublicKey: state.deviceKeys.ecdhPublicKey,
          keyFingerprint: state.deviceKeys.keyFingerprint,
        }),
      });

      setStoredSessionToken(res.sessionToken);

      if (res.room.wrappedRoomKey && res.room.wrappedRoomKeyIv) {
        const roomKey = await unwrapRoomKey(res.room.wrappedRoomKey, res.room.wrappedRoomKeyIv, wrapKey);
        await saveRoomKey(res.room.id, roomKey);
      }

      if (document.getElementById('join-fix-name')?.checked) {
        setFixedDisplayName(displayName);
      } else if (getFixedDisplayName()) {
        setFixedDisplayName('');
      }

      form.reset();
      applyFixedDisplayName();
      await enterRoom(res.room.id, {
        room: res.room,
        participant: res.participant,
        participants: res.participants || [res.participant],
      });
    } catch (err) {
      playErrorSound();
      errEl.textContent = err.message || 'Failed to join room.';
      errEl.classList.remove('hidden');
    } finally {
      state.isSubmitting = false;
      setButtonLoading(submitBtn, false);
    }
  });
}

// --- Settings & Owner Management Modals ---
function openSettingsModal() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  const isMuted = localStorage.getItem('quietroom_sound_muted') === 'true';
  const hideReads = localStorage.getItem('quietroom_hide_read_receipts') === 'true';
  const pushOn = localStorage.getItem('quietroom_push_enabled') !== 'false' && typeof Notification !== 'undefined' && Notification.permission === 'granted';
  const installed = isStandalonePwa();
  const fixedName = getFixedDisplayName();
  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div style="margin-bottom:16px;padding-bottom:14px;border-bottom:1px solid var(--border);">
      <strong>Fixed Display Name</strong>
      <div class="muted-text" style="margin-bottom:8px;">Automatically fill your name when creating or joining rooms.</div>
      <div style="display:flex;gap:8px;align-items:center;">
        <input id="m-fixed-name-input" type="text" maxlength="40" placeholder="Enter fixed name..." value="${escapeHtml(fixedName)}" style="flex:1;min-width:0;" autocomplete="off" />
        <button id="m-save-fixed-name" class="btn btn-primary btn-sm" type="button">Save</button>
        ${fixedName ? '<button id="m-clear-fixed-name" class="btn btn-ghost btn-sm" type="button">Clear</button>' : ''}
      </div>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
      <div>
        <strong>Appearance</strong>
        <div class="muted-text">Current: ${isDark ? 'Dark' : 'Light'} mode</div>
      </div>
      <button id="m-toggle-theme" class="btn btn-secondary btn-sm" type="button">Switch to ${isDark ? 'Light' : 'Dark'}</button>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
      <div>
        <strong>Notification Sounds</strong>
        <div class="muted-text">Chime on messages & calls</div>
      </div>
      <button id="m-toggle-sound" class="btn btn-secondary btn-sm" type="button">${isMuted ? 'Muted' : 'Enabled'}</button>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
      <div>
        <strong>Read Receipts (Blue Ticks)</strong>
        <div class="muted-text">Let others see when you read messages</div>
      </div>
      <button id="m-toggle-reads" class="btn btn-secondary btn-sm" type="button">${hideReads ? 'Off' : 'On'}</button>
    </div>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;">
      <div>
        <strong>Background Notifications</strong>
        <div class="muted-text">Alert when app is in background</div>
      </div>
      <button id="m-toggle-push" class="btn btn-secondary btn-sm" type="button">${pushOn ? 'Enabled' : 'Enable'}</button>
    </div>
    <div style="margin-bottom:16px;">
      <strong>Device Identity Fingerprint</strong>
      <div class="muted-text" style="margin-bottom:4px;">Share this to verify your identity with others:</div>
      <code class="fp-code">${escapeHtml(state.deviceKeys?.keyFingerprint || '')}</code>
    </div>
    ${!installed ? `<button id="m-install-app" class="btn btn-primary btn-block" type="button">Install QuietRoom App</button>` : '<div class="muted-text">Running as installed app.</div>'}
  `;
  openModal('Settings', wrap);
  wrap.querySelector('#m-save-fixed-name').addEventListener('click', () => {
    const val = wrap.querySelector('#m-fixed-name-input').value.trim();
    if (!val) {
      showToast('Enter a name or click Clear.');
      return;
    }
    setFixedDisplayName(val);
    showToast('Fixed display name saved.');
    closeModal();
    openSettingsModal();
  });
  wrap.querySelector('#m-clear-fixed-name')?.addEventListener('click', () => {
    setFixedDisplayName('');
    showToast('Fixed display name cleared.');
    closeModal();
    openSettingsModal();
  });
  wrap.querySelector('#m-toggle-theme').addEventListener('click', () => {
    toggleTheme();
    closeModal();
    openSettingsModal();
  });
  wrap.querySelector('#m-toggle-sound').addEventListener('click', () => {
    localStorage.setItem('quietroom_sound_muted', String(!isMuted));
    closeModal();
    openSettingsModal();
  });
  wrap.querySelector('#m-toggle-reads').addEventListener('click', () => {
    localStorage.setItem('quietroom_hide_read_receipts', String(!hideReads));
    closeModal();
    openSettingsModal();
  });
  wrap.querySelector('#m-toggle-push').addEventListener('click', async () => {
    if (typeof Notification === 'undefined') {
      return showToast('Notifications are not supported in this browser.');
    }
    if (pushOn) {
      localStorage.setItem('quietroom_push_enabled', 'false');
      await unsubscribeFromWebPush();
      showToast('Outside notifications disabled.');
    } else {
      const perm = await Notification.requestPermission();
      if (perm === 'granted') {
        localStorage.setItem('quietroom_push_enabled', 'true');
        await subscribeToWebPush();
        showToast('Outside notifications enabled.');
      } else {
        showToast('Notification permission denied.');
      }
    }
    closeModal();
    openSettingsModal();
  });
  wrap.querySelector('#m-install-app')?.addEventListener('click', () => {
    closeModal();
    triggerPwaInstall();
  });
}

function initOwnerControls() {
  document.getElementById('btn-owner-rename').addEventListener('click', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <div class="field">
        <label for="own-rename">New room name</label>
        <input id="own-rename" type="text" required maxlength="80" value="${escapeHtml(state.room.name)}" />
      </div>
      <button class="btn btn-primary btn-block" type="submit">Save</button>
    `;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = form.querySelector('#own-rename').value.trim();
      if (!name) return;
      await apiFetch(`/api/rooms/${state.room.id}`, { method: 'PATCH', body: JSON.stringify({ name }) });
      closeModal();
      showToast('Room renamed.');
    });
    openModal('Rename Room', form);
  });

  document.getElementById('btn-owner-passcode').addEventListener('click', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <div class="field">
        <label for="own-pw">New passcode</label>
        <input id="own-pw" type="password" required minlength="4" maxlength="128" />
      </div>
      <button class="btn btn-primary btn-block" type="submit">Update Passcode</button>
    `;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const passcode = form.querySelector('#own-pw').value;
      if (passcode.length < 4 || !state.roomKey) return;
      const e2eeSalt = generateSaltBase64();
      const { authVerifier, wrapKey } = await derivePasscodeKeys(passcode, e2eeSalt);
      const { wrappedRoomKey, wrappedRoomKeyIv } = await wrapRoomKey(state.roomKey, wrapKey);
      await apiFetch(`/api/rooms/${state.room.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ passcodeVerifier: authVerifier, e2eeSalt, wrappedRoomKey, wrappedRoomKeyIv }),
      });
      closeModal();
      showToast('Passcode updated.');
    });
    openModal('Change Passcode', form);
  });

  document.getElementById('btn-owner-lock').addEventListener('click', async () => {
    const nextLock = !state.room.isLocked;
    await apiFetch(`/api/rooms/${state.room.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ isLocked: nextLock }),
    });
    showToast(nextLock ? 'Room locked.' : 'Room unlocked.');
  });

  document.getElementById('btn-owner-permanent').addEventListener('click', async () => {
    await apiFetch(`/api/rooms/${state.room.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ roomType: 'permanent' }),
    });
    showToast('Room converted to permanent.');
  });

  document.getElementById('btn-owner-expiry').addEventListener('click', () => {
    const form = document.createElement('form');
    form.innerHTML = `
      <div class="field">
        <label for="own-exp-mins">New duration from now (minutes)</label>
        <input id="own-exp-mins" type="number" min="1" max="43200" value="60" required />
      </div>
      <button class="btn btn-primary btn-block" type="submit">Update Expiry</button>
    `;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const mins = parseInt(form.querySelector('#own-exp-mins').value, 10);
      await apiFetch(`/api/rooms/${state.room.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ roomType: 'temporary', durationMinutes: mins }),
      });
      closeModal();
      showToast('Room expiry updated.');
    });
    openModal('Change Room Expiry', form);
  });

  document.getElementById('btn-owner-invites').addEventListener('click', async () => {
    const data = await apiFetch(`/api/rooms/${state.room.id}/invitations`);
    const wrap = document.createElement('div');
    const renderList = (invites) => {
      wrap.innerHTML = `
        <button id="m-new-invite" class="btn btn-primary btn-sm btn-block" type="button" style="margin-bottom:12px;">Generate New Invite Link</button>
        <div id="m-inv-list" style="display:flex;flex-direction:column;gap:8px;"></div>
      `;
      const listEl = wrap.querySelector('#m-inv-list');
      for (const inv of invites) {
        const row = document.createElement('div');
        row.className = 'copy-row';
        const url = `${window.location.origin}/?invite=${inv.invite_code}`;
        row.innerHTML = `
          <code class="copy-value truncate">${escapeHtml(inv.is_revoked ? '[Revoked] ' : '')}${escapeHtml(url)}</code>
          <button class="btn btn-ghost btn-sm m-copy" type="button">Copy</button>
          ${!inv.is_revoked ? '<button class="btn btn-danger btn-sm m-revoke" type="button">Revoke</button>' : ''}
        `;
        row.querySelector('.m-copy').addEventListener('click', () => {
          navigator.clipboard.writeText(url);
          showToast('Invite copied.');
        });
        row.querySelector('.m-revoke')?.addEventListener('click', async () => {
          await apiFetch(`/api/rooms/${state.room.id}/invitations/${inv.id}`, { method: 'DELETE' });
          const updated = await apiFetch(`/api/rooms/${state.room.id}/invitations`);
          renderList(updated.invitations);
        });
        listEl.appendChild(row);
      }
      wrap.querySelector('#m-new-invite').addEventListener('click', async () => {
        await apiFetch(`/api/rooms/${state.room.id}/invitations`, { method: 'POST', body: JSON.stringify({}) });
        const updated = await apiFetch(`/api/rooms/${state.room.id}/invitations`);
        renderList(updated.invitations);
      });
    };
    renderList(data.invitations || []);
    openModal('Manage Invitations', wrap);
  });

  document.getElementById('btn-owner-delete').addEventListener('click', () => {
    const wrap = document.createElement('div');
    wrap.innerHTML = `
      <p>Permanently delete <strong>${escapeHtml(state.room.name)}</strong> and all encrypted messages?</p>
      <div class="modal-actions">
        <button id="m-cancel-del" class="btn btn-secondary" type="button">Cancel</button>
        <button id="m-confirm-del" class="btn btn-danger" type="button">Delete Room</button>
      </div>
    `;
    openModal('Delete Room', wrap);
    wrap.querySelector('#m-cancel-del').addEventListener('click', closeModal);
    wrap.querySelector('#m-confirm-del').addEventListener('click', async () => {
      await apiFetch(`/api/rooms/${state.room.id}`, { method: 'DELETE' });
      closeModal();
    });
  });
}

// --- Bootstrap ---
async function bootstrap() {
  initTheme();
  renderIcons();
  initPwa();

  state.deviceKeys = await getOrCreateDeviceKeys();

  // Password visibility toggles
  document.querySelectorAll('.toggle-pw').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.getAttribute('data-target'));
      const isPw = input.type === 'password';
      input.type = isPw ? 'text' : 'password';
      btn.querySelector('.icon').setAttribute('data-icon', isPw ? 'eye-off' : 'eye');
      renderIcons(btn);
    });
  });

  // Navigation buttons
  document.getElementById('btn-go-create').addEventListener('click', () => showView('view-create'));
  document.getElementById('btn-go-join').addEventListener('click', () => showView('view-join'));
  document.getElementById('btn-sidebar-new').addEventListener('click', () => showView('view-create'));
  document.getElementById('btn-sidebar-join').addEventListener('click', () => showView('view-join'));
  document.getElementById('btn-sidebar-home').addEventListener('click', () => {
    renderRecentRooms();
    showView('view-home');
  });
  document.querySelectorAll('.btn-back-home').forEach((b) =>
    b.addEventListener('click', () => {
      renderRecentRooms();
      showView('view-home');
    })
  );
  document.getElementById('btn-leave-room-view').addEventListener('click', () => {
    renderRecentRooms();
    showView('view-home');
  });

  // Modals & Panels
  document.getElementById('btn-home-settings').addEventListener('click', openSettingsModal);
  document.getElementById('btn-chat-settings').addEventListener('click', openSettingsModal);
  document.getElementById('btn-close-modal').addEventListener('click', closeModal);
  document.getElementById('btn-toggle-info').addEventListener('click', () => {
    document.getElementById('info-panel').classList.toggle('hidden');
  });
  const headerMoreBtn = document.getElementById('btn-header-more');
  const headerMoreMenu = document.getElementById('header-more-menu');
  headerMoreBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    headerMoreMenu.classList.toggle('hidden');
  });
  document.addEventListener('click', () => {
    headerMoreMenu?.classList.add('hidden');
  });
  document.getElementById('h-more-info')?.addEventListener('click', () => {
    headerMoreMenu.classList.add('hidden');
    document.getElementById('info-panel').classList.toggle('hidden');
  });
  document.getElementById('h-more-search')?.addEventListener('click', () => {
    headerMoreMenu.classList.add('hidden');
    document.getElementById('btn-toggle-search').click();
  });
  document.getElementById('h-more-timer')?.addEventListener('click', (e) => {
    e.stopPropagation();
    headerMoreMenu.classList.add('hidden');
    const menu = document.getElementById('disappear-menu');
    // Ensure parent is visible temporarily or open modal/popover
    document.querySelector('#btn-disappear-timer')?.closest('.desktop-only')?.classList.remove('desktop-only');
    menu.classList.toggle('hidden');
  });
  document.getElementById('btn-close-info').addEventListener('click', () => {
    document.getElementById('info-panel').classList.add('hidden');
  });
  document.getElementById('btn-mobile-rooms').addEventListener('click', (e) => {
    e.stopPropagation();
    document.getElementById('sidebar-rooms').classList.toggle('open');
  });
  document.addEventListener('click', (e) => {
    const sidebar = document.getElementById('sidebar-rooms');
    if (sidebar.classList.contains('open') && !sidebar.contains(e.target)) {
      sidebar.classList.remove('open');
    }
  });
  document.getElementById('btn-info-copy-code').addEventListener('click', () => {
    if (state.room) {
      navigator.clipboard.writeText(state.room.roomCode);
      showToast('Room ID copied.');
    }
  });
  document.getElementById('btn-info-share-invite').addEventListener('click', async () => {
    if (!state.room) return;
    const url = `${window.location.origin}/?code=${encodeURIComponent(state.room.roomCode)}`;
    if (navigator.share) {
      try {
        await navigator.share({
          title: `Join ${state.room.name} on QuietRoom`,
          text: `Room ID: ${state.room.roomCode}`,
          url,
        });
        return;
      } catch {
        // user cancelled or unsupported
      }
    }
    navigator.clipboard.writeText(url);
    showToast('Room link copied.');
  });
  document.getElementById('btn-export-chat').addEventListener('click', () => {
    if (state.room) {
      chat.exportTranscript(state.room.name);
      showToast('Chat transcript exported.');
    }
  });

  initCreateRoom();
  initJoinRoom();
  initOwnerControls();
  applyFixedDisplayName();

  // Deep link (?invite=... or ?code=...)
  const params = new URLSearchParams(window.location.search);
  const inviteParam = params.get('invite');
  const codeParam = params.get('code');
  if (inviteParam || codeParam) {
    document.getElementById('join-room-input').value = inviteParam || codeParam;
    showView('view-join');
  }

  // Dismiss boot splash immediately once device keys are ready (don't block on network)
  const splash = document.getElementById('app-splash');
  if (splash) {
    splash.classList.add('fade-out');
    setTimeout(() => splash.remove(), 250);
  }

  // Load existing rooms in background with skeleton
  const recentSkel = document.getElementById('home-recent-skeleton');
  if (getStoredSessionToken()) {
    recentSkel?.classList.remove('hidden');
    try {
      const { rooms } = await apiFetch('/api/rooms/mine');
      state.myRooms = await Promise.all(
        (rooms || []).map(async (r) => {
          const rk = await loadRoomKey(r.room.id);
          const lastPreview = await formatLastMessagePreview(r.lastMessage, rk);
          return {
            ...r,
            unread: r.unreadCount || 0,
            lastPreview,
            lastTime: r.lastMessage?.created_at || r.room.createdAt,
          };
        })
      );
      renderRecentRooms();
      if (state.myRooms.length > 0) {
        ensureSocketConnected();
      }
      if (localStorage.getItem('quietroom_push_enabled') !== 'false') {
        subscribeToWebPush();
      }
    } catch {
      // ignore invalid/expired session
    } finally {
      recentSkel?.classList.add('hidden');
    }
  }
}

bootstrap();
