'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * In-memory database adapter for local development and automated testing
 * when live Supabase credentials are not configured.
 * Optionally persists state to a JSON file if persistPath is provided.
 */
class MemoryAdapter {
  constructor(persistPath = null) {
    this.persistPath = persistPath;
    this.state = {
      rooms: new Map(),
      sessions: new Map(),
      participants: new Map(),
      messages: new Map(),
      attachments: new Map(),
      reactions: new Map(),
      invitations: new Map(),
      call_sessions: new Map(),
      reports: new Map(),
      push_subscriptions: new Map(),
      blobs: new Map(),
    };
    if (this.persistPath && fs.existsSync(this.persistPath)) {
      this._load();
    }
  }

  _save() {
    if (!this.persistPath) return;
    const dir = path.dirname(this.persistPath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const serializable = {};
    for (const [k, map] of Object.entries(this.state)) {
      if (k === 'blobs') {
        serializable[k] = Array.from(map.entries()).map(([bk, buf]) => [bk, buf.toString('base64')]);
      } else {
        serializable[k] = Array.from(map.entries());
      }
    }
    fs.writeFileSync(this.persistPath, JSON.stringify(serializable), 'utf8');
  }

  _load() {
    const raw = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
    for (const [k, entries] of Object.entries(raw)) {
      if (k === 'blobs') {
        this.state[k] = new Map(entries.map(([bk, b64]) => [bk, Buffer.from(b64, 'base64')]));
      } else {
        this.state[k] = new Map(entries);
      }
    }
  }

  _now() {
    return new Date().toISOString();
  }

  // --- Rooms ---
  async createRoom(data) {
    const id = data.id || crypto.randomUUID();
    const now = this._now();
    const room = {
      id,
      is_locked: false,
      max_participants: 20,
      wrapped_room_key: null,
      wrapped_room_key_iv: null,
      owner_session_id: null,
      expires_at: null,
      created_at: now,
      updated_at: now,
      ...data,
    };
    this.state.rooms.set(id, room);
    this._save();
    return { ...room };
  }

  async getRoomById(id) {
    const r = this.state.rooms.get(id);
    return r ? { ...r } : null;
  }

  async getRoomByCode(roomCode) {
    for (const r of this.state.rooms.values()) {
      if (r.room_code === roomCode) return { ...r };
    }
    return null;
  }

  async updateRoom(id, patch) {
    const r = this.state.rooms.get(id);
    if (!r) return null;
    const updated = { ...r, ...patch, updated_at: this._now() };
    this.state.rooms.set(id, updated);
    this._save();
    return { ...updated };
  }

  async deleteRoom(id) {
    if (!this.state.rooms.has(id)) return false;
    this.state.rooms.delete(id);
    for (const [pid, p] of this.state.participants) {
      if (p.room_id === id) this.state.participants.delete(pid);
    }
    for (const [mid, m] of this.state.messages) {
      if (m.room_id === id) this.state.messages.delete(mid);
    }
    for (const [aid, a] of this.state.attachments) {
      if (a.room_id === id) {
        this.state.blobs.delete(a.storage_path);
        this.state.attachments.delete(aid);
      }
    }
    for (const [rid, r] of this.state.reactions) {
      if (r.room_id === id) this.state.reactions.delete(rid);
    }
    for (const [iid, inv] of this.state.invitations) {
      if (inv.room_id === id) this.state.invitations.delete(iid);
    }
    for (const [cid, c] of this.state.call_sessions) {
      if (c.room_id === id) this.state.call_sessions.delete(cid);
    }
    this._save();
    return true;
  }

  async deleteExpiredRooms(nowIso) {
    const nowMs = Date.parse(nowIso);
    let count = 0;
    for (const r of Array.from(this.state.rooms.values())) {
      if (r.room_type === 'temporary' && r.expires_at && Date.parse(r.expires_at) <= nowMs) {
        await this.deleteRoom(r.id);
        count++;
      }
    }
    return count;
  }

  // --- Sessions ---
  async createSession(data) {
    const id = data.id || crypto.randomUUID();
    const now = this._now();
    const session = {
      id,
      identity_public_key: null,
      ecdh_public_key: null,
      key_fingerprint: null,
      ip_hash: null,
      user_agent_hash: null,
      last_seen_at: now,
      created_at: now,
      ...data,
    };
    this.state.sessions.set(id, session);
    this._save();
    return { ...session };
  }

  async getSessionByTokenHash(tokenHash) {
    for (const s of this.state.sessions.values()) {
      if (s.token_hash === tokenHash) return { ...s };
    }
    return null;
  }

  async updateSession(id, patch) {
    const s = this.state.sessions.get(id);
    if (!s) return null;
    const updated = { ...s, ...patch };
    this.state.sessions.set(id, updated);
    this._save();
    return { ...updated };
  }

  async deleteExpiredSessions(nowIso) {
    const nowMs = Date.parse(nowIso);
    let count = 0;
    for (const [id, s] of this.state.sessions) {
      if (Date.parse(s.expires_at) <= nowMs) {
        this.state.sessions.delete(id);
        count++;
      }
    }
    if (count > 0) this._save();
    return count;
  }

  // --- Participants ---
  async upsertParticipant(data) {
    for (const [id, p] of this.state.participants) {
      if (p.room_id === data.room_id && p.session_id === data.session_id) {
        const updated = {
          ...p,
          display_name: data.display_name,
          identity_public_key: data.identity_public_key ?? p.identity_public_key,
          ecdh_public_key: data.ecdh_public_key ?? p.ecdh_public_key,
          key_fingerprint: data.key_fingerprint ?? p.key_fingerprint,
          last_seen_at: this._now(),
        };
        this.state.participants.set(id, updated);
        this._save();
        return { ...updated };
      }
    }
    const id = data.id || crypto.randomUUID();
    const now = this._now();
    const participant = {
      id,
      role: 'member',
      status: 'active',
      is_online: false,
      identity_public_key: null,
      ecdh_public_key: null,
      key_fingerprint: null,
      last_read_at: null,
      last_seen_at: now,
      joined_at: now,
      ...data,
    };
    this.state.participants.set(id, participant);
    this._save();
    return { ...participant };
  }

  async getParticipantById(id) {
    const p = this.state.participants.get(id);
    return p ? { ...p } : null;
  }

  async getParticipantByRoomAndSession(roomId, sessionId) {
    for (const p of this.state.participants.values()) {
      if (p.room_id === roomId && p.session_id === sessionId) return { ...p };
    }
    return null;
  }

  async listActiveParticipants(roomId) {
    return Array.from(this.state.participants.values())
      .filter((p) => p.room_id === roomId && p.status === 'active')
      .sort((a, b) => Date.parse(a.joined_at) - Date.parse(b.joined_at))
      .map((p) => ({ ...p }));
  }

  async listRoomsForSession(sessionId) {
    const results = [];
    for (const p of this.state.participants.values()) {
      if (p.session_id === sessionId && p.status === 'active') {
        const room = this.state.rooms.get(p.room_id);
        if (room) results.push({ participant: { ...p }, room: { ...room } });
      }
    }
    return results;
  }

  async updateParticipant(id, patch) {
    const p = this.state.participants.get(id);
    if (!p) return null;
    const updated = { ...p, ...patch };
    this.state.participants.set(id, updated);
    this._save();
    return { ...updated };
  }

  async setAllParticipantsOffline() {
    for (const [id, p] of this.state.participants) {
      if (p.is_online) {
        this.state.participants.set(id, { ...p, is_online: false });
      }
    }
    this._save();
  }

  // --- Messages ---
  async createMessage(data) {
    for (const m of this.state.messages.values()) {
      if (m.room_id === data.room_id && m.client_msg_id === data.client_msg_id) {
        return { message: { ...m }, duplicate: true };
      }
    }
    const id = data.id || crypto.randomUUID();
    const message = {
      id,
      message_type: 'text',
      signature: null,
      reply_to_id: null,
      is_edited: false,
      is_deleted: false,
      is_pinned: false,
      disappear_at: null,
      delivered_to: [],
      read_by: [],
      created_at: this._now(),
      edited_at: null,
      ...data,
    };
    this.state.messages.set(id, message);
    this._save();
    return { message: { ...message }, duplicate: false };
  }

  async getMessageById(id) {
    const m = this.state.messages.get(id);
    return m ? { ...m } : null;
  }

  async listMessages(roomId, { limit = 50, before = null } = {}) {
    const nowMs = Date.now();
    let msgs = Array.from(this.state.messages.values()).filter(
      (m) => m.room_id === roomId && (!m.disappear_at || Date.parse(m.disappear_at) > nowMs)
    );
    if (before) {
      const beforeMs = Date.parse(before);
      msgs = msgs.filter((m) => Date.parse(m.created_at) < beforeMs);
    }
    msgs.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return msgs.slice(0, limit).reverse().map((m) => ({ ...m }));
  }

  async deleteExpiredMessages(nowIso) {
    const nowMs = Date.parse(nowIso);
    let count = 0;
    for (const [id, m] of this.state.messages) {
      if (m.disappear_at && Date.parse(m.disappear_at) <= nowMs) {
        this.state.messages.delete(id);
        count++;
      }
    }
    if (count > 0) this._save();
    return count;
  }

  async updateMessage(id, patch) {
    const m = this.state.messages.get(id);
    if (!m) return null;
    const updated = { ...m, ...patch };
    this.state.messages.set(id, updated);
    this._save();
    return { ...updated };
  }

  // --- Attachments ---
  async createAttachment(data) {
    const id = data.id || crypto.randomUUID();
    const att = { id, message_id: null, is_view_once: false, viewed_by: [], created_at: this._now(), ...data };
    this.state.attachments.set(id, att);
    this._save();
    return { ...att };
  }

  async updateAttachment(id, patch) {
    const a = this.state.attachments.get(id);
    if (!a) return null;
    const updated = { ...a, ...patch };
    this.state.attachments.set(id, updated);
    this._save();
    return { ...updated };
  }

  async getAttachmentById(id) {
    const a = this.state.attachments.get(id);
    return a ? { ...a } : null;
  }

  async listAttachmentsByMessageIds(messageIds) {
    const set = new Set(messageIds);
    return Array.from(this.state.attachments.values())
      .filter((a) => a.message_id && set.has(a.message_id))
      .map((a) => ({ ...a }));
  }

  async linkAttachmentToMessage(attachmentId, messageId) {
    const a = this.state.attachments.get(attachmentId);
    if (!a) return null;
    const updated = { ...a, message_id: messageId };
    this.state.attachments.set(attachmentId, updated);
    this._save();
    return { ...updated };
  }

  async uploadBlob(storagePath, buffer) {
    this.state.blobs.set(storagePath, Buffer.from(buffer));
    this._save();
  }

  async downloadBlob(storagePath) {
    const buf = this.state.blobs.get(storagePath);
    if (!buf) throw new Error('Attachment blob not found');
    return Buffer.from(buf);
  }

  // --- Reactions ---
  async toggleReaction({ message_id, room_id, participant_id, emoji }) {
    for (const [id, r] of this.state.reactions) {
      if (r.message_id === message_id && r.participant_id === participant_id && r.emoji === emoji) {
        this.state.reactions.delete(id);
        this._save();
        return { added: false };
      }
    }
    const id = crypto.randomUUID();
    this.state.reactions.set(id, { id, message_id, room_id, participant_id, emoji, created_at: this._now() });
    this._save();
    return { added: true };
  }

  async listReactionsByMessageIds(messageIds) {
    const set = new Set(messageIds);
    return Array.from(this.state.reactions.values())
      .filter((r) => set.has(r.message_id))
      .map((r) => ({ ...r }));
  }

  // --- Invitations ---
  async createInvitation(data) {
    const id = data.id || crypto.randomUUID();
    const inv = { id, max_uses: null, use_count: 0, is_revoked: false, expires_at: null, created_at: this._now(), ...data };
    this.state.invitations.set(id, inv);
    this._save();
    return { ...inv };
  }

  async getInvitationByCode(code) {
    for (const inv of this.state.invitations.values()) {
      if (inv.invite_code === code) return { ...inv };
    }
    return null;
  }

  async listInvitations(roomId) {
    return Array.from(this.state.invitations.values())
      .filter((inv) => inv.room_id === roomId)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .map((inv) => ({ ...inv }));
  }

  async updateInvitation(id, patch) {
    const inv = this.state.invitations.get(id);
    if (!inv) return null;
    const updated = { ...inv, ...patch };
    this.state.invitations.set(id, updated);
    this._save();
    return { ...updated };
  }

  // --- Call Sessions ---
  async createCallSession(data) {
    const id = data.id || crypto.randomUUID();
    const call = { id, status: 'active', active_participants: [], started_at: this._now(), ended_at: null, ...data };
    this.state.call_sessions.set(id, call);
    this._save();
    return { ...call };
  }

  async getActiveCallSession(roomId) {
    const calls = Array.from(this.state.call_sessions.values())
      .filter((c) => c.room_id === roomId && c.status === 'active')
      .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
    return calls[0] ? { ...calls[0] } : null;
  }

  async updateCallSession(id, patch) {
    const c = this.state.call_sessions.get(id);
    if (!c) return null;
    const updated = { ...c, ...patch };
    this.state.call_sessions.set(id, updated);
    this._save();
    return { ...updated };
  }

  // --- Reports ---
  async createReport(data) {
    const id = data.id || crypto.randomUUID();
    const report = { id, status: 'open', created_at: this._now(), ...data };
    this.state.reports.set(id, report);
    this._save();
    return { ...report };
  }

  // --- Web Push Subscriptions ---
  async savePushSubscription({ session_id, endpoint, p256dh, auth }) {
    for (const [id, sub] of this.state.push_subscriptions) {
      if (sub.endpoint === endpoint) {
        const updated = { ...sub, session_id, p256dh, auth };
        this.state.push_subscriptions.set(id, updated);
        this._save();
        return { ...updated };
      }
    }
    const id = crypto.randomUUID();
    const sub = { id, session_id, endpoint, p256dh, auth, created_at: this._now() };
    this.state.push_subscriptions.set(id, sub);
    this._save();
    return { ...sub };
  }

  async deletePushSubscription(endpoint) {
    for (const [id, sub] of this.state.push_subscriptions) {
      if (sub.endpoint === endpoint) {
        this.state.push_subscriptions.delete(id);
        this._save();
        return true;
      }
    }
    return false;
  }

  async listPushSubscriptionsBySessionIds(sessionIds) {
    const set = new Set(sessionIds);
    return Array.from(this.state.push_subscriptions.values())
      .filter((s) => set.has(s.session_id))
      .map((s) => ({ ...s }));
  }
}

module.exports = MemoryAdapter;
