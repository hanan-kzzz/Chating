// QuietRoom Messaging Module (E2EE Chat, Replies, Edits, Reactions, Files, Voice, Search)

import { apiFetch } from './api.js';
import { emitWithAck, getSocket } from './socket.js';
import {
  encryptMessage,
  decryptMessage,
  verifyMessageSignature,
  encryptBytes,
  decryptBytes,
} from './crypto.js';
import { iconSvg, escapeHtml, formatMessageHtml, playNotificationChime, playMessageSentSound, playReactionSound, showToast } from './ui.js';

const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '🎉'];
const COMPOSER_EMOJIS = [
  '😀','😂','🥹','😍','🤔','👍','👎',
  '❤️','🔥','🎉','👏','🙏','🤝','✨',
  '😎','🥳','😢','😮','😡','✅','🔒',
];

export class ChatController {
  constructor({ getState, onUnreadChange }) {
    this.getState = getState;
    this.onUnreadChange = onUnreadChange;
    this.messages = []; // decrypted message objects
    this.seenIds = new Set();
    this.blobUrlCache = new Map(); // attachmentId -> objectUrl
    this.pendingDownloads = new Map(); // attachmentId -> Promise<objectUrl>
    this.localPreviewCache = new Map(); // clientMsgId -> { objectUrl, mimeCategory, name }
    this.viewOnceMode = false;
    this.voiceViewOnce = false;
    this.snapViewOnce = false;
    this.replyTo = null;
    this.editingMessage = null;
    this.searchQuery = '';
    this.typingPeers = new Map(); // participantId -> timeoutId
    this.typingDebounce = null;
    this.isRecording = false;
    this.mediaRecorder = null;
    this.recordedChunks = [];
    this.recordInterval = null;
    this.recordSeconds = 0;
    this.disappearAfterSeconds = 0;
    this.expiryTimers = new Map();

    this.bindDom();
  }

  bindDom() {
    this.listEl = document.getElementById('message-list');
    this.skeletonEl = document.getElementById('message-skeleton');
    this.inputEl = document.getElementById('message-input');
    this.actionBtn = document.getElementById('btn-composer-action');
    this.attachBtn = document.getElementById('btn-attach-file');
    this.cameraBtn = document.getElementById('btn-camera-capture');
    this.fileInput = document.getElementById('file-input');
    this.cameraInput = document.getElementById('camera-input');
    this.voiceBar = document.getElementById('voice-recording-bar');
    this.voiceTimerEl = document.getElementById('voice-rec-timer');
    this.cancelVoiceBtn = document.getElementById('btn-cancel-voice');
    this.sendVoiceBtn = document.getElementById('btn-send-voice');
    this.typingEl = document.getElementById('typing-indicator');
    this.contextEl = document.getElementById('composer-context');
    this.contextTitleEl = document.getElementById('composer-context-title');
    this.contextPreviewEl = document.getElementById('composer-context-preview');
    this.cancelContextBtn = document.getElementById('btn-cancel-context');
    this.unreadJumpBtn = document.getElementById('btn-unread-jump');
    this.searchBar = document.getElementById('search-bar');
    this.searchInput = document.getElementById('input-search-messages');
    this.searchCountEl = document.getElementById('search-count');

    this.inputEl.addEventListener('input', () => {
      this.autoResizeInput();
      this.updateActionButton();
      this.notifyTyping();
    });

    this.inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        if (this.inputEl.value.trim().length > 0) this.handleSendText();
      }
    });

    this.actionBtn.addEventListener('click', () => {
      if (this.inputEl.value.trim().length > 0) {
        this.handleSendText();
      } else {
        this.startVoiceRecording();
      }
    });
    this.cancelContextBtn.addEventListener('click', () => this.clearContext());

    this.attachBtn.addEventListener('click', () => this.fileInput.click());
    this.fileInput.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) this.handleFileUpload(file);
    });

    this.cameraBtn.addEventListener('click', () => this.openCameraSnap());
    this.cameraInput.addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (file) this.handleFileUpload(file, 'image');
    });

    this.snapModal = document.getElementById('camera-snap-modal');
    this.snapVideo = document.getElementById('snap-video');
    this.snapPreview = document.getElementById('snap-preview');
    this.snapCaptureBtn = document.getElementById('btn-snap-capture');
    this.snapConfirmWrap = document.getElementById('snap-confirm-actions');
    this.snapFacing = 'environment';
    this.snapStream = null;
    this.snapBlob = null;

    document.getElementById('btn-close-snap')?.addEventListener('click', () => this.closeCameraSnap());
    document.getElementById('btn-snap-switch')?.addEventListener('click', () => {
      this.snapFacing = this.snapFacing === 'environment' ? 'user' : 'environment';
      this.startCameraSnapStream();
    });
    this.snapCaptureBtn?.addEventListener('click', () => this.captureSnapFrame());
    document.getElementById('btn-snap-retake')?.addEventListener('click', () => {
      this.snapBlob = null;
      this.snapPreview.classList.add('hidden');
      this.snapVideo.classList.remove('hidden');
      this.snapCaptureBtn.classList.remove('hidden');
      this.snapConfirmWrap.classList.add('hidden');
    });
    document.getElementById('btn-snap-send')?.addEventListener('click', async () => {
      if (!this.snapBlob) return;
      const file = new File([this.snapBlob], `snap-${Date.now()}.jpg`, { type: 'image/jpeg' });
      const vo = this.snapViewOnce || this.viewOnceMode;
      this.closeCameraSnap();
      await this.handleFileUpload(file, 'image', vo);
    });

    // View-Once Toggles (Header, Voice, Camera Snap)
    this.viewOnceHeaderBtn = document.getElementById('btn-view-once-mode');
    this.viewOnceHeaderBtn?.addEventListener('click', () => {
      this.viewOnceMode = !this.viewOnceMode;
      this.viewOnceHeaderBtn.classList.toggle('active', this.viewOnceMode);
      this.viewOnceHeaderBtn.title = `View Once: ${this.viewOnceMode ? 'On' : 'Off'}`;
      showToast(this.viewOnceMode ? 'View Once enabled for next media' : 'View Once off');
    });

    this.voiceViewOnceBtn = document.getElementById('btn-voice-view-once');
    this.voiceViewOnceBtn?.addEventListener('click', () => {
      this.voiceViewOnce = !this.voiceViewOnce;
      this.voiceViewOnceBtn.classList.toggle('active', this.voiceViewOnce);
    });

    this.snapViewOnceBtn = document.getElementById('btn-snap-view-once');
    this.snapViewOnceBtn?.addEventListener('click', () => {
      this.snapViewOnce = !this.snapViewOnce;
      this.snapViewOnceBtn.classList.toggle('active', this.snapViewOnce);
    });

    // Clipboard Paste (Ctrl+V images/files)
    this.inputEl.addEventListener('paste', (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            this.handleFileUpload(file);
            break;
          }
        }
      }
    });

    // Drag & Drop over chat area
    const dropZone = document.getElementById('chat-drop-zone');
    const dropOverlay = document.getElementById('drop-overlay');
    let dragCounter = 0;
    dropZone?.addEventListener('dragenter', (e) => {
      if (e.dataTransfer?.types?.includes('Files')) {
        e.preventDefault();
        dragCounter++;
        dropOverlay?.classList.remove('hidden');
      }
    });
    dropZone?.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
    });
    dropZone?.addEventListener('dragleave', () => {
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) dropOverlay?.classList.add('hidden');
    });
    dropZone?.addEventListener('drop', (e) => {
      e.preventDefault();
      dragCounter = 0;
      dropOverlay?.classList.add('hidden');
      const file = e.dataTransfer?.files?.[0];
      if (file) this.handleFileUpload(file);
    });

    // Lightbox close handlers
    this.lightboxEl = document.getElementById('media-lightbox');
    this.lightboxContent = document.getElementById('lightbox-content');
    this.lightboxFilename = document.getElementById('lightbox-filename');
    this.lightboxDownload = document.getElementById('lightbox-download');
    document.getElementById('btn-close-lightbox')?.addEventListener('click', () => this.closeLightbox());
    this.lightboxEl?.addEventListener('click', (e) => {
      if (e.target === this.lightboxEl || e.target === this.lightboxContent) this.closeLightbox();
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !this.lightboxEl?.classList.contains('hidden')) this.closeLightbox();
    });

    this.cancelVoiceBtn.addEventListener('click', () => this.stopVoiceRecording(false));
    this.sendVoiceBtn.addEventListener('click', () => this.stopVoiceRecording(true));

    this.unreadJumpBtn.addEventListener('click', () => {
      this.scrollToBottom(true);
      this.unreadJumpBtn.classList.add('hidden');
    });

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.isNearBottom()) {
        this.markVisibleAsRead();
      }
    });

    this.listEl.addEventListener('scroll', () => {
      if (this.isNearBottom()) {
        this.unreadJumpBtn.classList.add('hidden');
        this.markVisibleAsRead();
      }
    });

    document.getElementById('btn-toggle-search').addEventListener('click', () => {
      this.searchBar.classList.toggle('hidden');
      if (!this.searchBar.classList.contains('hidden')) {
        this.searchInput.focus();
      } else {
        this.searchQuery = '';
        this.searchInput.value = '';
        this.renderAllMessages();
      }
    });

    document.getElementById('btn-close-search').addEventListener('click', () => {
      this.searchBar.classList.add('hidden');
      this.searchQuery = '';
      this.searchInput.value = '';
      this.renderAllMessages();
    });

    this.searchInput.addEventListener('input', () => {
      this.searchQuery = this.searchInput.value.trim().toLowerCase();
      this.renderAllMessages();
    });

    // Disappearing timer popover
    this.disappearBtn = document.getElementById('btn-disappear-timer');
    this.disappearMenu = document.getElementById('disappear-menu');
    this.disappearBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.emojiPopover.classList.add('hidden');
      this.disappearMenu.classList.toggle('hidden');
    });
    this.disappearMenu.querySelectorAll('.popover-item').forEach((item) => {
      item.addEventListener('click', () => {
        this.disappearAfterSeconds = parseInt(item.getAttribute('data-seconds'), 10) || 0;
        this.disappearMenu.querySelectorAll('.popover-item').forEach((i) => i.classList.remove('active'));
        item.classList.add('active');
        this.disappearBtn.classList.toggle('btn-timer-active', this.disappearAfterSeconds > 0);
        this.disappearBtn.title = `Disappearing timer: ${item.textContent}`;
        this.disappearMenu.classList.add('hidden');
        if (this.disappearAfterSeconds > 0) showToast(`Disappearing messages: ${item.textContent}`);
      });
    });

    // Emoji picker popover
    this.emojiBtn = document.getElementById('btn-emoji-picker');
    this.emojiPopover = document.getElementById('emoji-picker-popover');
    for (const em of COMPOSER_EMOJIS) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'emoji-btn';
      b.textContent = em;
      b.addEventListener('click', () => {
        const start = this.inputEl.selectionStart ?? this.inputEl.value.length;
        const end = this.inputEl.selectionEnd ?? this.inputEl.value.length;
        const v = this.inputEl.value;
        this.inputEl.value = v.slice(0, start) + em + v.slice(end);
        this.inputEl.focus();
        this.inputEl.selectionStart = this.inputEl.selectionEnd = start + em.length;
        this.updateActionButton();
        this.emojiPopover.classList.add('hidden');
      });
      this.emojiPopover.appendChild(b);
    }
    this.emojiBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.disappearMenu.classList.add('hidden');
      this.emojiPopover.classList.toggle('hidden');
    });
    document.addEventListener('click', () => {
      this.disappearMenu.classList.add('hidden');
      this.emojiPopover.classList.add('hidden');
    });

    // Pinned bar controls
    this.pinnedBar = document.getElementById('pinned-bar');
    this.pinnedBarText = document.getElementById('pinned-bar-text');
    document.getElementById('btn-jump-pinned').addEventListener('click', () => {
      const pinned = this.messages.find((m) => m.is_pinned && !m.is_deleted);
      if (pinned) {
        const el = this.listEl.querySelector(`[data-msg-id="${pinned.id}"]`);
        el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
    document.getElementById('btn-unpin-bar').addEventListener('click', () => {
      const pinned = this.messages.find((m) => m.is_pinned && !m.is_deleted);
      if (pinned) this.togglePin(pinned.id, false);
    });
  }

  updateActionButton() {
    const hasText = this.inputEl.value.trim().length > 0;
    this.actionBtn.innerHTML = `<span class="icon">${iconSvg(hasText ? 'send' : 'mic')}</span>`;
    this.actionBtn.setAttribute('aria-label', hasText ? 'Send message' : 'Record voice message');
    this.actionBtn.title = hasText ? 'Send' : 'Voice message';
  }

  autoResizeInput() {
    this.inputEl.style.height = 'auto';
    this.inputEl.style.height = `${Math.min(this.inputEl.scrollHeight, 120)}px`;
  }

  isNearBottom() {
    return this.listEl.scrollHeight - this.listEl.scrollTop - this.listEl.clientHeight < 90;
  }

  scrollToBottom(smooth = false) {
    this.listEl.scrollTo({
      top: this.listEl.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    });
  }

  clearRoomState() {
    this.messages = [];
    this.seenIds.clear();
    this.clearContext();
    this.typingPeers.clear();
    this.updateTypingUi();
    for (const t of this.expiryTimers.values()) clearTimeout(t);
    this.expiryTimers.clear();
    this.pinnedBar?.classList.add('hidden');
    for (const url of this.blobUrlCache.values()) {
      URL.revokeObjectURL(url);
    }
    this.blobUrlCache.clear();
    for (const entry of this.localPreviewCache.values()) {
      URL.revokeObjectURL(entry.objectUrl);
    }
    this.localPreviewCache.clear();
    this.listEl.querySelectorAll('.msg-row, .empty-chat-note').forEach((el) => el.remove());
  }

  showSkeleton(show) {
    this.skeletonEl.classList.toggle('hidden', !show);
  }

  async loadHistory(roomId) {
    this.clearRoomState();
    this.showSkeleton(true);
    try {
      const data = await apiFetch(`/api/rooms/${roomId}/messages?limit=50`);
      this.showSkeleton(false);
      for (const raw of data.messages || []) {
        await this.ingestRawMessage(raw, false);
      }
      this.renderAllMessages();
      this.updatePinnedBar();
      this.scrollToBottom(false);
      this.markVisibleAsRead();
    } catch (err) {
      this.showSkeleton(false);
      showToast(err.message || 'Failed to load message history.');
    }
  }

  async ingestRawMessage(raw, shouldRender = true) {
    if (this.seenIds.has(raw.id)) {
      return;
    }
    // Replace optimistic message if this is the server-confirmed version
    const optIdx = raw.client_msg_id
      ? this.messages.findIndex((m) => m.isOptimistic && m.client_msg_id === raw.client_msg_id)
      : -1;
    if (optIdx === -1 && raw.client_msg_id && this.seenIds.has(raw.client_msg_id)) {
      return;
    }
    this.seenIds.add(raw.id);
    if (raw.client_msg_id) this.seenIds.add(raw.client_msg_id);

    const { roomKey, participants } = this.getState();
    let text = '';
    let verified = false;

    if (raw.is_deleted) {
      text = '';
    } else if (roomKey && raw.ciphertext && raw.iv) {
      try {
        const decrypted = await decryptMessage(roomKey, raw.ciphertext, raw.iv);
        text = decrypted?.text ?? '';
        const sender = participants.find((p) => p.id === raw.sender_participant_id);
        if (sender?.identity_public_key && raw.signature) {
          verified = await verifyMessageSignature(
            sender.identity_public_key,
            raw.ciphertext,
            raw.iv,
            raw.signature
          );
        }
      } catch {
        text = '[Unable to decrypt message]';
      }
    } else {
      text = '[Waiting for encryption key...]';
    }

    const msgObj = { ...raw, decryptedText: text, verified, isOptimistic: false };
    if (msgObj.disappear_at && Date.parse(msgObj.disappear_at) <= Date.now()) {
      return;
    }
    if (optIdx !== -1) {
      this.messages[optIdx] = msgObj;
    } else {
      this.messages.push(msgObj);
    }
    this.scheduleExpiry(msgObj);

    if (shouldRender) {
      const { participant } = this.getState();
      if (participant && msgObj.sender_participant_id !== participant.id) {
        playNotificationChime();
      }
      const wasNearBottom = this.isNearBottom();
      if (optIdx !== -1) {
        this.listEl.querySelector(`[data-client-msg-id="${raw.client_msg_id}"]`)?.remove();
      }
      this.renderSingleMessage(msgObj);
      this.updatePinnedBar();
      if (wasNearBottom) {
        this.scrollToBottom(true);
        if (!document.hidden) this.markVisibleAsRead();
      } else {
        this.unreadJumpBtn.classList.remove('hidden');
      }
    }
  }

  scheduleExpiry(msg) {
    if (!msg.disappear_at || this.expiryTimers.has(msg.id)) return;
    const delay = Date.parse(msg.disappear_at) - Date.now();
    if (delay <= 0) return;
    const timer = setTimeout(() => {
      this.expiryTimers.delete(msg.id);
      this.messages = this.messages.filter((m) => m.id !== msg.id);
      this.listEl.querySelector(`[data-msg-id="${msg.id}"]`)?.remove();
      this.updatePinnedBar();
    }, delay);
    this.expiryTimers.set(msg.id, timer);
  }

  async redecryptAll() {
    const { roomKey } = this.getState();
    if (!roomKey) return;
    for (const msg of this.messages) {
      if (!msg.is_deleted && msg.ciphertext && msg.iv) {
        try {
          const dec = await decryptMessage(roomKey, msg.ciphertext, msg.iv);
          msg.decryptedText = dec?.text ?? '';
        } catch {
          // keep existing
        }
      }
    }
    this.renderAllMessages();
  }

  renderAllMessages() {
    this.listEl.querySelectorAll('.msg-row, .empty-chat-note').forEach((el) => el.remove());
    let matchCount = 0;
    const frag = document.createDocumentFragment();

    if (this.messages.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'msg-row system empty-chat-note';
      empty.textContent = 'Messages in this room are end-to-end encrypted.';
      frag.appendChild(empty);
    } else {
      for (const msg of this.messages) {
        const isMatch = this.searchQuery && !msg.is_deleted && msg.decryptedText.toLowerCase().includes(this.searchQuery);
        if (isMatch) matchCount++;
        const row = this.buildMessageRow(msg, isMatch);
        if (row) frag.appendChild(row);
      }
    }
    this.listEl.appendChild(frag);

    if (this.searchQuery) {
      this.searchCountEl.textContent = `${matchCount} match${matchCount === 1 ? '' : 'es'}`;
    } else {
      this.searchCountEl.textContent = '';
    }
  }

  renderSingleMessage(msg, isSearchMatch = false) {
    const existing = this.listEl.querySelector(`[data-msg-id="${msg.id}"]`);
    if (existing) existing.remove();
    this.listEl.querySelector('.empty-chat-note')?.remove();
    const row = this.buildMessageRow(msg, isSearchMatch);
    if (row) this.listEl.appendChild(row);
  }

  buildMessageRow(msg, isSearchMatch = false) {
    const { participant } = this.getState();
    const isOwn = participant && msg.sender_participant_id === participant.id;
    const isOwner = participant && participant.role === 'owner';

    const row = document.createElement('div');
    row.className = `msg-row ${isOwn ? 'own' : ''} ${isSearchMatch ? 'search-match' : ''} ${msg.isOptimistic ? 'sending' : ''}`;
    row.dataset.msgId = msg.id;
    if (msg.client_msg_id) row.dataset.clientMsgId = msg.client_msg_id;

    if (!isOwn) {
      const senderEl = document.createElement('div');
      senderEl.className = 'msg-sender';
      senderEl.innerHTML = `<span>${escapeHtml(msg.sender_name || 'Participant')}</span>`;
      if (msg.verified) {
        const shield = document.createElement('span');
        shield.className = 'icon';
        shield.title = 'Signature verified';
        shield.innerHTML = iconSvg('shield-check');
        senderEl.appendChild(shield);
      }
      row.appendChild(senderEl);
    }

    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    bubble.addEventListener('click', () => {
      const wasOpen = row.classList.contains('actions-open');
      this.listEl.querySelectorAll('.msg-row.actions-open').forEach((r) => r.classList.remove('actions-open'));
      if (!wasOpen) row.classList.add('actions-open');
    });

    if (msg.reply_to_id && !msg.is_deleted) {
      const parent = this.messages.find((m) => m.id === msg.reply_to_id);
      if (parent) {
        const quote = document.createElement('div');
        quote.className = 'msg-reply-quote';
        quote.textContent = `${parent.sender_name}: ${parent.is_deleted ? 'Deleted message' : parent.decryptedText.slice(0, 80)}`;
        bubble.appendChild(quote);
      }
    }

    if (msg.is_deleted) {
      const del = document.createElement('span');
      del.className = 'msg-deleted';
      del.textContent = 'This message was deleted';
      bubble.appendChild(del);
    } else {
      if (msg.decryptedText) {
        const textNode = document.createElement('div');
        textNode.innerHTML = formatMessageHtml(msg.decryptedText);
        bubble.appendChild(textNode);
      }

      if (Array.isArray(msg.attachments) && msg.attachments.length > 0) {
        for (const att of msg.attachments) {
          const attWrap = document.createElement('div');
          attWrap.className = 'msg-attachment';
          const localPrev = msg.client_msg_id ? this.localPreviewCache.get(msg.client_msg_id) : null;
          if (att.is_view_once) {
            this.renderViewOnceAttachment(att, attWrap, msg);
          } else if (localPrev) {
            this.renderAttachmentElement(attWrap, localPrev.objectUrl, localPrev.mimeCategory, localPrev.name);
            if (msg.isOptimistic) {
              const badge = document.createElement('div');
              badge.className = 'upload-progress-pill';
              badge.innerHTML = '<span class="btn-spinner"></span><span>Encrypting & sending...</span>';
              attWrap.appendChild(badge);
            }
          } else {
            attWrap.innerHTML = '<div class="attachment-skeleton"><span class="btn-spinner"></span><span>Decrypting...</span></div>';
            this.renderEncryptedAttachment(att, attWrap);
          }
          bubble.appendChild(attWrap);
        }
      }
    }

    // Footer: timestamp + edited + receipts inside bottom-right of bubble
    const footer = document.createElement('div');
    footer.className = 'msg-footer';
    const time = new Date(msg.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const metaSpan = document.createElement('span');
    metaSpan.textContent = `${time}${msg.is_edited && !msg.is_deleted ? ' · edited' : ''}${msg.disappear_at ? ' · ephemeral' : ''}${msg.is_pinned ? ' · pinned' : ''}`;
    footer.appendChild(metaSpan);

    if (isOwn && !msg.is_deleted) {
      const receipt = document.createElement('span');
      const deliveredToOthers = (msg.delivered_to || []).some((id) => id !== participant.id);
      const readByOthers = (msg.read_by || []).some((id) => id !== participant.id);
      if (msg.isOptimistic) {
        receipt.className = 'msg-receipt icon pending';
        receipt.innerHTML = iconSvg('clock');
        receipt.title = 'Sending...';
      } else if (readByOthers) {
        receipt.className = 'msg-receipt icon read';
        receipt.innerHTML = iconSvg('check-check');
        receipt.title = 'Seen';
      } else if (deliveredToOthers) {
        receipt.className = 'msg-receipt icon delivered';
        receipt.innerHTML = iconSvg('check-check');
        receipt.title = 'Delivered';
      } else {
        receipt.className = 'msg-receipt icon sent';
        receipt.innerHTML = iconSvg('check');
        receipt.title = 'Sent';
      }
      footer.appendChild(receipt);
    }
    bubble.appendChild(footer);

    row.appendChild(bubble);

    // Reactions
    if (Array.isArray(msg.reactions) && msg.reactions.length > 0 && !msg.is_deleted) {
      const grouped = {};
      for (const r of msg.reactions) {
        if (!grouped[r.emoji]) grouped[r.emoji] = [];
        grouped[r.emoji].push(r.participant_id);
      }
      const reactBar = document.createElement('div');
      reactBar.className = 'msg-reactions';
      for (const [emoji, pids] of Object.entries(grouped)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = `reaction-chip ${participant && pids.includes(participant.id) ? 'active' : ''}`;
        chip.textContent = `${emoji} ${pids.length}`;
        chip.addEventListener('click', () => this.toggleReaction(msg.id, emoji));
        reactBar.appendChild(chip);
      }
      row.appendChild(reactBar);
    }

    // Action bar (Reaction Pill + Icon Command Pill)
    if (!msg.is_deleted) {
      const actions = document.createElement('div');
      actions.className = 'msg-actions-bar';

      const reactPill = document.createElement('div');
      reactPill.className = 'msg-react-pill';
      for (const emoji of QUICK_REACTIONS) {
        const rBtn = document.createElement('button');
        rBtn.type = 'button';
        rBtn.className = 'msg-react-btn';
        rBtn.textContent = emoji;
        rBtn.title = `React ${emoji}`;
        rBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          row.classList.remove('actions-open');
          this.toggleReaction(msg.id, emoji);
        });
        reactPill.appendChild(rBtn);
      }
      actions.appendChild(reactPill);

      const cmdPill = document.createElement('div');
      cmdPill.className = 'msg-cmd-pill';

      const makeCmd = (iconName, label, onClick, isDanger = false) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `msg-action-btn ${isDanger ? 'danger' : ''}`;
        btn.innerHTML = `<span class="icon">${iconSvg(iconName)}</span><span>${label}</span>`;
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          row.classList.remove('actions-open');
          onClick();
        });
        return btn;
      };

      cmdPill.appendChild(makeCmd('corner-up-left', 'Reply', () => this.setReplyContext(msg)));
      cmdPill.appendChild(makeCmd('pin', msg.is_pinned ? 'Unpin' : 'Pin', () => this.togglePin(msg.id, !msg.is_pinned)));

      if (isOwn && msg.message_type === 'text') {
        cmdPill.appendChild(makeCmd('pencil', 'Edit', () => this.setEditContext(msg)));
      }
      if (isOwn || isOwner) {
        cmdPill.appendChild(makeCmd('trash-2', 'Delete', () => this.deleteMessage(msg.id), true));
      }

      actions.appendChild(cmdPill);
      row.appendChild(actions);
    }

    return row;
  }

  async fetchAndDecryptAttachment(att) {
    const { room, roomKey } = this.getState();
    if (!roomKey) throw new Error('Key unavailable');
    if (this.blobUrlCache.has(att.id)) {
      return { objectUrl: this.blobUrlCache.get(att.id), meta: {} };
    }
    if (!this.pendingDownloads.has(att.id)) {
      const task = (async () => {
        const [meta, encryptedBuf] = await Promise.all([
          decryptMessage(roomKey, att.encrypted_metadata, att.metadata_iv),
          apiFetch(`/api/rooms/${room.id}/attachments/${att.id}`),
        ]);
        const decryptedBuf = await decryptBytes(roomKey, encryptedBuf, att.file_iv);
        const blob = new Blob([decryptedBuf], { type: meta.mimeType || 'application/octet-stream' });
        const objectUrl = URL.createObjectURL(blob);
        if (!att.is_view_once) {
          this.blobUrlCache.set(att.id, objectUrl);
        }
        return { objectUrl, meta };
      })();
      this.pendingDownloads.set(att.id, task);
      task.finally(() => this.pendingDownloads.delete(att.id));
    }
    return this.pendingDownloads.get(att.id);
  }

  async renderEncryptedAttachment(att, container) {
    const { roomKey } = this.getState();
    if (!roomKey) {
      container.textContent = '[Encrypted file — key unavailable]';
      return;
    }
    try {
      const { objectUrl, meta } = await this.fetchAndDecryptAttachment(att);
      this.renderAttachmentElement(container, objectUrl, att.mime_category, meta.name);
    } catch {
      container.textContent = '[Failed to decrypt attachment]';
    }
  }

  renderViewOnceAttachment(att, container, msg) {
    const { room, participant } = this.getState();
    const isSender = participant && msg.sender_participant_id === participant.id;
    const viewedBy = Array.isArray(att.viewed_by) ? att.viewed_by : [];
    const alreadyViewedByMe = participant && viewedBy.includes(participant.id);
    const openedByOther = participant && viewedBy.some((id) => id !== participant.id);

    const typeLabel = att.mime_category === 'video' ? 'Video' : att.mime_category === 'audio' ? 'Voice' : 'Photo';

    container.innerHTML = '';
    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'view-once-pill';

    if (isSender) {
      pill.disabled = true;
      pill.classList.toggle('opened', openedByOther);
      pill.innerHTML = `<span class="view-once-badge">1</span><span>${openedByOther ? `Opened` : `${typeLabel} · View once`}</span>`;
      container.appendChild(pill);
      return;
    }

    if (alreadyViewedByMe) {
      pill.disabled = true;
      pill.classList.add('opened');
      pill.innerHTML = `<span class="view-once-badge">1</span><span>Opened</span>`;
      container.appendChild(pill);
      return;
    }

    pill.innerHTML = `<span class="view-once-badge">1</span><span>Tap to ${att.mime_category === 'audio' ? 'play' : 'view'} ${typeLabel.toLowerCase()}</span>`;
    pill.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (pill.disabled) return;
      pill.disabled = true;
      pill.innerHTML = `<span class="btn-spinner"></span><span>Decrypting...</span>`;
      try {
        const { objectUrl } = await this.fetchAndDecryptAttachment(att);
        // Mark viewed on server immediately so it cannot be re-fetched
        await apiFetch(`/api/rooms/${room.id}/attachments/${att.id}/viewed`, { method: 'POST' });
        if (!viewedBy.includes(participant.id)) viewedBy.push(participant.id);
        att.viewed_by = viewedBy;

        if (att.mime_category === 'audio') {
          const audio = new Audio(objectUrl);
          pill.innerHTML = `<span class="view-once-badge">1</span><span>Playing voice...</span>`;
          const finishAudio = () => {
            URL.revokeObjectURL(objectUrl);
            pill.classList.add('opened');
            pill.innerHTML = `<span class="view-once-badge">1</span><span>Opened</span>`;
          };
          audio.addEventListener('ended', finishAudio);
          audio.addEventListener('error', finishAudio);
          audio.play().catch(finishAudio);
        } else {
          this.openLightbox(objectUrl, att.mime_category, `${typeLabel} (View once)`, true, () => {
            URL.revokeObjectURL(objectUrl);
            pill.classList.add('opened');
            pill.innerHTML = `<span class="view-once-badge">1</span><span>Opened</span>`;
          });
        }
      } catch (err) {
        pill.classList.add('opened');
        pill.innerHTML = `<span class="view-once-badge">1</span><span>${escapeHtml(err.message || 'Unavailable')}</span>`;
      }
    });
    container.appendChild(pill);
  }

  applyAttachmentViewed({ messageId, attachmentId, viewedBy }) {
    const msg = this.messages.find((m) => m.id === messageId);
    if (!msg || !Array.isArray(msg.attachments)) return;
    const att = msg.attachments.find((a) => a.id === attachmentId);
    if (att) {
      att.viewed_by = viewedBy;
      this.renderSingleMessage(msg);
    }
  }

  renderAttachmentElement(container, objectUrl, mimeCategory, fileName = 'document') {
    container.innerHTML = '';
    if (mimeCategory === 'image') {
      const img = document.createElement('img');
      img.src = objectUrl;
      img.alt = fileName || 'Image attachment';
      img.addEventListener('click', (e) => {
        e.stopPropagation();
        this.openLightbox(objectUrl, 'image', fileName);
      });
      container.appendChild(img);
    } else if (mimeCategory === 'video') {
      const video = document.createElement('video');
      video.src = objectUrl;
      video.controls = true;
      video.playsInline = true;
      container.appendChild(video);
    } else if (mimeCategory === 'audio') {
      container.appendChild(this.buildVoicePlayer(objectUrl));
    } else {
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = fileName || 'document';
      link.className = 'msg-doc-link';
      link.innerHTML = `${iconSvg('file')} <span>${escapeHtml(fileName || 'Document')}</span>`;
      container.appendChild(link);
    }
  }

  setReplyContext(msg) {
    this.editingMessage = null;
    this.replyTo = msg;
    this.contextTitleEl.textContent = `Replying to ${msg.sender_name}`;
    this.contextPreviewEl.textContent = msg.decryptedText || '[Attachment]';
    this.contextEl.classList.remove('hidden');
    this.inputEl.focus();
  }

  setEditContext(msg) {
    this.replyTo = null;
    this.editingMessage = msg;
    this.contextTitleEl.textContent = 'Editing message';
    this.contextPreviewEl.textContent = msg.decryptedText;
    this.contextEl.classList.remove('hidden');
    this.inputEl.value = msg.decryptedText;
    this.autoResizeInput();
    this.updateActionButton();
    this.inputEl.focus();
  }

  clearContext() {
    this.replyTo = null;
    this.editingMessage = null;
    this.contextEl.classList.add('hidden');
  }

  async handleSendText() {
    const text = this.inputEl.value.trim();
    if (!text) return;

    const { room, roomKey, deviceKeys, participant } = this.getState();
    if (!room || !roomKey) {
      showToast('Encryption key not ready yet.');
      return;
    }

    const isEditing = Boolean(this.editingMessage);
    const editMsgId = this.editingMessage?.id || null;
    const replyToId = this.replyTo?.id || null;
    const disappearSecs = this.disappearAfterSeconds || null;

    this.inputEl.value = '';
    this.autoResizeInput();
    this.updateActionButton();
    this.stopTypingNow();
    this.clearContext();

    let clientMsgId = null;
    if (!isEditing) {
      clientMsgId = crypto.randomUUID();
      const optimisticMsg = {
        id: `opt-${clientMsgId}`,
        client_msg_id: clientMsgId,
        room_id: room.id,
        sender_participant_id: participant.id,
        sender_name: participant.display_name,
        message_type: 'text',
        decryptedText: text,
        reply_to_id: replyToId,
        attachments: [],
        reactions: [],
        delivered_to: [],
        read_by: [],
        disappear_at: disappearSecs ? new Date(Date.now() + disappearSecs * 1000).toISOString() : null,
        created_at: new Date().toISOString(),
        isOptimistic: true,
      };
      this.messages.push(optimisticMsg);
      this.renderSingleMessage(optimisticMsg);
      this.scrollToBottom(true);
      playMessageSentSound();
    }

    try {
      const { ciphertext, iv, signature } = await encryptMessage(
        roomKey,
        { text, ts: Date.now() },
        deviceKeys.ecdsaPair.privateKey
      );

      if (isEditing) {
        await emitWithAck('message:edit', {
          roomId: room.id,
          messageId: editMsgId,
          ciphertext,
          iv,
          signature,
        });
      } else {
        const ack = await emitWithAck('message:send', {
          roomId: room.id,
          clientMsgId,
          messageType: 'text',
          ciphertext,
          iv,
          signature,
          replyToId,
          disappearAfterSeconds: disappearSecs,
        });
        if (ack?.message) await this.ingestRawMessage(ack.message, true);
      }
    } catch (err) {
      if (clientMsgId) {
        this.messages = this.messages.filter((m) => m.client_msg_id !== clientMsgId);
        this.listEl.querySelector(`[data-client-msg-id="${clientMsgId}"]`)?.remove();
      }
      showToast(err.message || 'Failed to send message.');
    }
  }

  async compressImageIfNeeded(file) {
    if (!file.type.startsWith('image/') || file.type === 'image/gif' || file.size < 150 * 1024) {
      return file;
    }
    try {
      const img = await new Promise((resolve, reject) => {
        const i = new Image();
        i.onload = () => resolve(i);
        i.onerror = reject;
        i.src = URL.createObjectURL(file);
      });
      const maxDim = 1600;
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        if (width > height) {
          height = Math.round((height * maxDim) / width);
          width = maxDim;
        } else {
          width = Math.round((width * maxDim) / height);
          height = maxDim;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      canvas.getContext('2d').drawImage(img, 0, 0, width, height);
      URL.revokeObjectURL(img.src);
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', 0.82));
      if (blob && blob.size < file.size) {
        return new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' });
      }
    } catch {
      // fallback to original file
    }
    return file;
  }

  async handleFileUpload(rawFile, forcedCategory = null, forcedViewOnce = null) {
    const { room, roomKey, deviceKeys, participant } = this.getState();
    if (!room || !roomKey) return showToast('Encryption key not ready.');

    const file = await this.compressImageIfNeeded(rawFile);
    if (file.size > 15 * 1024 * 1024) {
      return showToast('File exceeds 15 MB limit.');
    }

    let mimeCategory = forcedCategory || 'document';
    if (!forcedCategory) {
      if (file.type.startsWith('image/')) mimeCategory = 'image';
      else if (file.type.startsWith('video/')) mimeCategory = 'video';
      else if (file.type.startsWith('audio/')) mimeCategory = 'audio';
    }

    const isViewOnce = (forcedViewOnce !== null ? forcedViewOnce : this.viewOnceMode) && mimeCategory !== 'document';
    if (this.viewOnceMode) {
      this.viewOnceMode = false;
      this.viewOnceHeaderBtn?.classList.remove('active');
    }

    const clientMsgId = crypto.randomUUID();
    const localUrl = URL.createObjectURL(file);
    this.localPreviewCache.set(clientMsgId, {
      objectUrl: localUrl,
      mimeCategory,
      name: file.name,
    });

    // Immediately show optimistic media bubble in chat (WhatsApp-style)
    const optimisticMsg = {
      id: `opt-${clientMsgId}`,
      client_msg_id: clientMsgId,
      room_id: room.id,
      sender_participant_id: participant.id,
      sender_name: participant.display_name,
      message_type: mimeCategory === 'audio' ? 'voice' : 'file',
      decryptedText: '',
      attachments: [{ id: `opt-att-${clientMsgId}`, mime_category: mimeCategory, is_view_once: isViewOnce, viewed_by: [] }],
      reactions: [],
      delivered_to: [],
      read_by: [],
      created_at: new Date().toISOString(),
      isOptimistic: true,
    };
    this.messages.push(optimisticMsg);
    this.renderSingleMessage(optimisticMsg);
    this.scrollToBottom(true);

    try {
      const arrayBuffer = await file.arrayBuffer();
      const [{ encryptedBlob, iv: fileIv }, { ciphertext: encryptedMetadata, iv: metadataIv }] = await Promise.all([
        encryptBytes(roomKey, arrayBuffer),
        encryptMessage(
          roomKey,
          { name: file.name, mimeType: file.type, size: file.size },
          deviceKeys.ecdsaPair.privateKey
        ),
      ]);

      const form = new FormData();
      form.append('file', encryptedBlob, 'encrypted.bin');
      form.append('encryptedMetadata', encryptedMetadata);
      form.append('metadataIv', metadataIv);
      form.append('fileIv', fileIv);
      form.append('mimeCategory', mimeCategory);
      if (isViewOnce) form.append('isViewOnce', 'true');

      const { attachment } = await apiFetch(`/api/rooms/${room.id}/attachments`, {
        method: 'POST',
        body: form,
      }, 60000);

      const { ciphertext, iv, signature } = await encryptMessage(
        roomKey,
        { text: '', ts: Date.now() },
        deviceKeys.ecdsaPair.privateKey
      );

      const ack = await emitWithAck('message:send', {
        roomId: room.id,
        clientMsgId,
        messageType: mimeCategory === 'audio' ? 'voice' : 'file',
        ciphertext,
        iv,
        signature,
        attachmentIds: [attachment.id],
      });
      if (ack?.message) await this.ingestRawMessage(ack.message, true);
      playMessageSentSound();
    } catch (err) {
      this.messages = this.messages.filter((m) => m.client_msg_id !== clientMsgId);
      this.listEl.querySelector(`[data-client-msg-id="${clientMsgId}"]`)?.remove();
      showToast(err.message || 'Upload failed.');
    }
  }

  buildVoicePlayer(srcUrl) {
    const audio = new Audio(srcUrl);
    const wrap = document.createElement('div');
    wrap.className = 'voice-player';

    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'voice-play-btn';
    playBtn.setAttribute('aria-label', 'Play voice message');
    playBtn.innerHTML = `<span class="icon">${iconSvg('play')}</span>`;

    const trackWrap = document.createElement('div');
    trackWrap.className = 'voice-track-wrap';

    const track = document.createElement('div');
    track.className = 'voice-track';
    const fill = document.createElement('div');
    fill.className = 'voice-track-fill';
    track.appendChild(fill);

    const timeEl = document.createElement('span');
    timeEl.className = 'voice-time';
    timeEl.textContent = '0:00';

    const fmt = (sec) => {
      if (!Number.isFinite(sec) || sec < 0) return '0:00';
      const m = Math.floor(sec / 60);
      const s = String(Math.floor(sec % 60)).padStart(2, '0');
      return `${m}:${s}`;
    };

    audio.addEventListener('loadedmetadata', () => {
      if (Number.isFinite(audio.duration)) timeEl.textContent = fmt(audio.duration);
    });
    audio.addEventListener('timeupdate', () => {
      const pct = audio.duration ? (audio.currentTime / audio.duration) * 100 : 0;
      fill.style.width = `${Math.min(100, pct)}%`;
      timeEl.textContent = fmt(audio.currentTime);
    });
    audio.addEventListener('ended', () => {
      playBtn.innerHTML = `<span class="icon">${iconSvg('play')}</span>`;
      fill.style.width = '0%';
      timeEl.textContent = fmt(audio.duration);
    });

    playBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (audio.paused) {
        audio.play().catch(() => {});
        playBtn.innerHTML = `<span class="icon">${iconSvg('pause')}</span>`;
      } else {
        audio.pause();
        playBtn.innerHTML = `<span class="icon">${iconSvg('play')}</span>`;
      }
    });

    track.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
      const rect = track.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      audio.currentTime = ratio * audio.duration;
    });

    trackWrap.appendChild(track);
    trackWrap.appendChild(timeEl);
    wrap.appendChild(playBtn);
    wrap.appendChild(trackWrap);
    return wrap;
  }

  openLightbox(objectUrl, mimeCategory, fileName = 'media', isViewOnce = false, onClose = null) {
    if (!this.lightboxEl) return;
    this.lightboxOnClose = onClose;
    this.lightboxFilename.textContent = fileName;
    this.lightboxDownload.classList.toggle('hidden', isViewOnce);
    if (!isViewOnce) {
      this.lightboxDownload.href = objectUrl;
      this.lightboxDownload.download = fileName;
    }
    this.lightboxContent.innerHTML = '';
    if (mimeCategory === 'image') {
      const img = document.createElement('img');
      img.src = objectUrl;
      img.alt = fileName;
      this.lightboxContent.appendChild(img);
    } else if (mimeCategory === 'video') {
      const video = document.createElement('video');
      video.src = objectUrl;
      video.controls = true;
      video.autoplay = true;
      video.playsInline = true;
      if (isViewOnce) video.setAttribute('controlsList', 'nodownload');
      this.lightboxContent.appendChild(video);
    }
    this.lightboxEl.classList.remove('hidden');
  }

  closeLightbox() {
    if (!this.lightboxEl) return;
    this.lightboxEl.classList.add('hidden');
    this.lightboxContent.innerHTML = '';
    if (this.lightboxOnClose) {
      const cb = this.lightboxOnClose;
      this.lightboxOnClose = null;
      cb();
    }
  }

  async openCameraSnap() {
    if (!navigator.mediaDevices?.getUserMedia) {
      this.cameraInput.click();
      return;
    }
    this.snapBlob = null;
    this.snapPreview.classList.add('hidden');
    this.snapVideo.classList.remove('hidden');
    this.snapCaptureBtn.classList.remove('hidden');
    this.snapConfirmWrap.classList.add('hidden');
    this.snapViewOnce = false;
    this.snapViewOnceBtn?.classList.remove('active');
    this.snapModal.classList.remove('hidden');
    await this.startCameraSnapStream();
  }

  async startCameraSnapStream() {
    this.snapStream?.getTracks().forEach((t) => t.stop());
    try {
      this.snapStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: this.snapFacing },
        audio: false,
      });
      this.snapVideo.srcObject = this.snapStream;
      this.snapVideo.play().catch(() => {});
    } catch {
      this.closeCameraSnap();
      this.cameraInput.click();
    }
  }

  captureSnapFrame() {
    if (!this.snapVideo.videoWidth) return;
    const canvas = document.createElement('canvas');
    canvas.width = this.snapVideo.videoWidth;
    canvas.height = this.snapVideo.videoHeight;
    canvas.getContext('2d').drawImage(this.snapVideo, 0, 0);
    canvas.toBlob((blob) => {
      if (!blob) return;
      this.snapBlob = blob;
      this.snapPreview.src = URL.createObjectURL(blob);
      this.snapVideo.classList.add('hidden');
      this.snapPreview.classList.remove('hidden');
      this.snapCaptureBtn.classList.add('hidden');
      this.snapConfirmWrap.classList.remove('hidden');
    }, 'image/jpeg', 0.9);
  }

  closeCameraSnap() {
    this.snapStream?.getTracks().forEach((t) => t.stop());
    this.snapStream = null;
    this.snapVideo.srcObject = null;
    if (this.snapPreview.src?.startsWith('blob:')) {
      URL.revokeObjectURL(this.snapPreview.src);
      this.snapPreview.src = '';
    }
    this.snapBlob = null;
    this.snapModal?.classList.add('hidden');
  }

  async startVoiceRecording() {
    if (this.isRecording) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      this.recordedChunks = [];
      this.mediaRecorder = new MediaRecorder(stream);
      this.mediaRecorder.ondataavailable = (e) => {
        if (e.data.size > 0) this.recordedChunks.push(e.data);
      };
      this.mediaRecorder.start();
      this.isRecording = true;
      this.recordSeconds = 0;
      this.voiceTimerEl.textContent = '0:00';
      this.inputEl.classList.add('hidden');
      this.voiceBar.classList.remove('hidden');

      this.recordInterval = setInterval(() => {
        this.recordSeconds++;
        const m = Math.floor(this.recordSeconds / 60);
        const s = String(this.recordSeconds % 60).padStart(2, '0');
        this.voiceTimerEl.textContent = `${m}:${s}`;
      }, 1000);
    } catch {
      showToast('Microphone permission denied or unavailable.');
    }
  }

  stopVoiceRecording(send) {
    if (!this.isRecording || !this.mediaRecorder) return;
    clearInterval(this.recordInterval);
    this.isRecording = false;
    this.voiceBar.classList.add('hidden');
    this.inputEl.classList.remove('hidden');

    const recorder = this.mediaRecorder;
    recorder.onstop = async () => {
      recorder.stream.getTracks().forEach((t) => t.stop());
      if (send && this.recordedChunks.length > 0) {
        const mimeType = recorder.mimeType || 'audio/webm';
        const blob = new Blob(this.recordedChunks, { type: mimeType });
        const file = new File([blob], `voice-${Date.now()}.webm`, { type: mimeType });
        const vo = this.voiceViewOnce || this.viewOnceMode;
        this.voiceViewOnce = false;
        this.voiceViewOnceBtn?.classList.remove('active');
        await this.handleFileUpload(file, 'audio', vo);
      }
      this.recordedChunks = [];
    };
    recorder.stop();
  }

  async toggleReaction(messageId, emoji) {
    const { room } = this.getState();
    if (!room) return;
    try {
      playReactionSound();
      await emitWithAck('reaction:toggle', { roomId: room.id, messageId, emoji });
    } catch (err) {
      showToast(err.message);
    }
  }

  async deleteMessage(messageId) {
    const { room } = this.getState();
    if (!room) return;
    try {
      await emitWithAck('message:delete', { roomId: room.id, messageId });
    } catch (err) {
      showToast(err.message);
    }
  }

  notifyTyping() {
    const { room } = this.getState();
    const socket = getSocket();
    if (!room || !socket?.connected) return;

    if (!this.typingDebounce) {
      socket.emit('typing:start', { roomId: room.id });
    } else {
      clearTimeout(this.typingDebounce);
    }
    this.typingDebounce = setTimeout(() => {
      this.stopTypingNow();
    }, 2200);
  }

  stopTypingNow() {
    if (this.typingDebounce) {
      clearTimeout(this.typingDebounce);
      this.typingDebounce = null;
    }
    const { room } = this.getState();
    const socket = getSocket();
    if (room && socket?.connected) {
      socket.emit('typing:stop', { roomId: room.id });
    }
  }

  handleTypingEvent({ participantId, isTyping }) {
    if (this.typingPeers.has(participantId)) {
      clearTimeout(this.typingPeers.get(participantId));
      this.typingPeers.delete(participantId);
    }
    if (isTyping) {
      const timer = setTimeout(() => {
        this.typingPeers.delete(participantId);
        this.updateTypingUi();
      }, 3500);
      this.typingPeers.set(participantId, timer);
    }
    this.updateTypingUi();
  }

  updateTypingUi() {
    const { participants } = this.getState();
    const names = Array.from(this.typingPeers.keys())
      .map((id) => participants.find((p) => p.id === id)?.display_name)
      .filter(Boolean);

    if (names.length === 0) {
      this.typingEl.classList.add('hidden');
      this.typingEl.textContent = '';
    } else {
      this.typingEl.classList.remove('hidden');
      this.typingEl.textContent =
        names.length === 1 ? `${names[0]} is typing...` : `${names.join(', ')} are typing...`;
    }
  }

  markVisibleAsRead() {
    if (localStorage.getItem('quietroom_hide_read_receipts') === 'true') return;
    const { room, participant } = this.getState();
    const socket = getSocket();
    if (!room || !participant || !socket?.connected) return;
    const unreadIds = this.messages
      .filter((m) => m.sender_participant_id !== participant.id && !(m.read_by || []).includes(participant.id))
      .map((m) => m.id);
    if (unreadIds.length > 0) {
      socket.emit('message:receipt', { roomId: room.id, messageIds: unreadIds, type: 'read' });
    }
  }

  applyReceiptUpdate({ participantId, type, messageIds }) {
    const field = type === 'delivered' ? 'delivered_to' : 'read_by';
    for (const id of messageIds) {
      const msg = this.messages.find((m) => m.id === id);
      if (msg) {
        const arr = Array.isArray(msg[field]) ? msg[field] : [];
        if (!arr.includes(participantId)) arr.push(participantId);
        msg[field] = arr;
        this.renderSingleMessage(msg);
      }
    }
  }

  async applyMessageUpdated(updatedRaw) {
    const idx = this.messages.findIndex((m) => m.id === updatedRaw.id);
    if (idx === -1) return;
    const { roomKey } = this.getState();
    let text = '';
    if (roomKey && updatedRaw.ciphertext && updatedRaw.iv) {
      const dec = await decryptMessage(roomKey, updatedRaw.ciphertext, updatedRaw.iv).catch(() => null);
      text = dec?.text ?? '';
    }
    this.messages[idx] = { ...this.messages[idx], ...updatedRaw, decryptedText: text };
    this.renderSingleMessage(this.messages[idx]);
  }

  applyMessageDeleted(messageId) {
    const idx = this.messages.findIndex((m) => m.id === messageId);
    if (idx === -1) return;
    this.messages[idx] = { ...this.messages[idx], is_deleted: true, decryptedText: '' };
    this.renderSingleMessage(this.messages[idx]);
  }

  applyReactionsUpdated(messageId, reactions) {
    const idx = this.messages.findIndex((m) => m.id === messageId);
    if (idx === -1) return;
    this.messages[idx].reactions = reactions;
    this.renderSingleMessage(this.messages[idx]);
  }

  async togglePin(messageId, pinned) {
    const { room } = this.getState();
    if (!room) return;
    try {
      await emitWithAck('message:pin', { roomId: room.id, messageId, pinned });
    } catch (err) {
      showToast(err.message);
    }
  }

  applyMessagePinned(messageId, isPinned) {
    const idx = this.messages.findIndex((m) => m.id === messageId);
    if (idx !== -1) {
      this.messages[idx].is_pinned = isPinned;
      this.renderSingleMessage(this.messages[idx]);
    }
    this.updatePinnedBar();
  }

  updatePinnedBar() {
    const pinned = [...this.messages].reverse().find((m) => m.is_pinned && !m.is_deleted);
    if (!pinned) {
      this.pinnedBar.classList.add('hidden');
      return;
    }
    this.pinnedBarText.textContent = `${pinned.sender_name}: ${pinned.decryptedText || '[Attachment]'}`;
    this.pinnedBar.classList.remove('hidden');
  }

  exportTranscript(roomName) {
    const lines = this.messages.map((m) => {
      const ts = new Date(m.created_at).toISOString();
      const body = m.is_deleted ? '[Deleted]' : (m.decryptedText || '[Attachment]');
      return `[${ts}] ${m.sender_name}: ${body}`;
    });
    const content = `QuietRoom Transcript — ${roomName}\nExported: ${new Date().toISOString()}\n\n${lines.join('\n')}`;
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `quietroom-${roomName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
}
