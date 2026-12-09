'use strict';

const { createClient } = require('@supabase/supabase-js');
const config = require('../config');

class SupabaseAdapter {
  constructor() {
    const url = (config.supabaseUrl || '').trim();
    const key = (config.supabaseServiceRoleKey || '').trim();
    if (!url || !key) {
      throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required when USE_MEMORY_DB is false.');
    }
    this.client = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    this.bucket = config.supabaseStorageBucket;
  }

  // --- Rooms ---
  async createRoom(data) {
    const { data: room, error } = await this.client.from('rooms').insert(data).select().single();
    if (error) throw error;
    return room;
  }

  async getRoomById(id) {
    const { data, error } = await this.client.from('rooms').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    return data;
  }

  async getRoomByCode(roomCode) {
    const { data, error } = await this.client.from('rooms').select('*').eq('room_code', roomCode).maybeSingle();
    if (error) throw error;
    return data;
  }

  async updateRoom(id, patch) {
    const { data, error } = await this.client.from('rooms').update(patch).eq('id', id).select().single();
    if (error) throw error;
    return data;
  }

  async deleteRoom(id) {
    // Delete storage objects for this room first
    const { data: attachments } = await this.client.from('attachments').select('storage_path').eq('room_id', id);
    if (attachments && attachments.length > 0) {
      const paths = attachments.map((a) => a.storage_path).filter(Boolean);
      if (paths.length > 0) {
        await this.client.storage.from(this.bucket).remove(paths).catch(() => {});
      }
    }
    const { error } = await this.client.from('rooms').delete().eq('id', id);
    if (error) throw error;
    return true;
  }

  async deleteExpiredRooms(nowIso) {
    const { data: expired, error: fetchErr } = await this.client
      .from('rooms')
      .select('id')
      .eq('room_type', 'temporary')
      .not('expires_at', 'is', null)
      .lte('expires_at', nowIso);
    if (fetchErr) throw fetchErr;
    let count = 0;
    for (const r of expired || []) {
      await this.deleteRoom(r.id);
      count++;
    }
    return count;
  }

  // --- Sessions ---
  async createSession(data) {
    const { data: session, error } = await this.client.from('sessions').insert(data).select().single();
    if (error) throw error;
    return session;
  }

  async getSessionByTokenHash(tokenHash) {
    const { data, error } = await this.client
      .from('sessions')
      .select('*')
      .eq('token_hash', tokenHash)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async updateSession(id, patch) {
    const { data, error } = await this.client.from('sessions').update(patch).eq('id', id).select().single();
    if (error) throw error;
    return data;
  }

  async deleteExpiredSessions(nowIso) {
    const { error, count } = await this.client
      .from('sessions')
      .delete({ count: 'exact' })
      .lte('expires_at', nowIso);
    if (error) throw error;
    return count || 0;
  }

  // --- Participants ---
  async upsertParticipant(data) {
    const { data: existing, error: findErr } = await this.client
      .from('participants')
      .select('*')
      .eq('room_id', data.room_id)
      .eq('session_id', data.session_id)
      .maybeSingle();
    if (findErr) throw findErr;

    if (existing) {
      const { data: updated, error } = await this.client
        .from('participants')
        .update({
          display_name: data.display_name,
          identity_public_key: data.identity_public_key ?? existing.identity_public_key,
          ecdh_public_key: data.ecdh_public_key ?? existing.ecdh_public_key,
          key_fingerprint: data.key_fingerprint ?? existing.key_fingerprint,
          last_seen_at: new Date().toISOString(),
        })
        .eq('id', existing.id)
        .select()
        .single();
      if (error) throw error;
      return updated;
    }

    const { data: created, error } = await this.client.from('participants').insert(data).select().single();
    if (error) throw error;
    return created;
  }

  async getParticipantById(id) {
    const { data, error } = await this.client.from('participants').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    return data;
  }

  async getParticipantByRoomAndSession(roomId, sessionId) {
    const { data, error } = await this.client
      .from('participants')
      .select('*')
      .eq('room_id', roomId)
      .eq('session_id', sessionId)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async listActiveParticipants(roomId) {
    const { data, error } = await this.client
      .from('participants')
      .select('*')
      .eq('room_id', roomId)
      .eq('status', 'active')
      .order('joined_at', { ascending: true });
    if (error) throw error;
    return data || [];
  }

  async listRoomsForSession(sessionId) {
    const { data, error } = await this.client
      .from('participants')
      .select('*, rooms(*)')
      .eq('session_id', sessionId)
      .eq('status', 'active');
    if (error) throw error;
    return (data || []).filter((p) => p.rooms).map((p) => ({ participant: p, room: p.rooms }));
  }

  async updateParticipant(id, patch) {
    const { data, error } = await this.client.from('participants').update(patch).eq('id', id).select().single();
    if (error) throw error;
    return data;
  }

  async setAllParticipantsOffline() {
    await this.client.from('participants').update({ is_online: false }).eq('is_online', true);
  }

  // --- Messages ---
  async createMessage(data) {
    // Idempotent insert by (room_id, client_msg_id)
    const { data: existing } = await this.client
      .from('messages')
      .select('*')
      .eq('room_id', data.room_id)
      .eq('client_msg_id', data.client_msg_id)
      .maybeSingle();
    if (existing) return { message: existing, duplicate: true };

    const { data: created, error } = await this.client.from('messages').insert(data).select().single();
    if (error) throw error;
    return { message: created, duplicate: false };
  }

  async getMessageById(id) {
    const { data, error } = await this.client.from('messages').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    return data;
  }

  async listMessages(roomId, { limit = 50, before = null } = {}) {
    const nowIso = new Date().toISOString();
    let query = this.client
      .from('messages')
      .select('*')
      .eq('room_id', roomId)
      .or(`disappear_at.is.null,disappear_at.gt.${nowIso}`)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (before) {
      query = query.lt('created_at', before);
    }
    const { data, error } = await query;
    if (error) throw error;
    return (data || []).reverse();
  }

  async deleteExpiredMessages(nowIso) {
    const { error, count } = await this.client
      .from('messages')
      .delete({ count: 'exact' })
      .not('disappear_at', 'is', null)
      .lte('disappear_at', nowIso);
    if (error) throw error;
    return count || 0;
  }

  async updateMessage(id, patch) {
    const { data, error } = await this.client.from('messages').update(patch).eq('id', id).select().single();
    if (error) throw error;
    return data;
  }

  // --- Attachments ---
  async createAttachment(data) {
    const { data: created, error } = await this.client.from('attachments').insert(data).select().single();
    if (error) throw error;
    return created;
  }

  async getAttachmentById(id) {
    const { data, error } = await this.client.from('attachments').select('*').eq('id', id).maybeSingle();
    if (error) throw error;
    return data;
  }

  async listAttachmentsByMessageIds(messageIds) {
    if (!messageIds || messageIds.length === 0) return [];
    const { data, error } = await this.client
      .from('attachments')
      .select('*')
      .in('message_id', messageIds);
    if (error) throw error;
    return data || [];
  }

  async linkAttachmentToMessage(attachmentId, messageId) {
    const { data, error } = await this.client
      .from('attachments')
      .update({ message_id: messageId })
      .eq('id', attachmentId)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async updateAttachment(id, patch) {
    const { data, error } = await this.client
      .from('attachments')
      .update(patch)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async uploadBlob(storagePath, buffer) {
    const { error } = await this.client.storage
      .from(this.bucket)
      .upload(storagePath, buffer, { contentType: 'application/octet-stream', upsert: false });
    if (error) throw error;
  }

  async downloadBlob(storagePath) {
    const { data, error } = await this.client.storage.from(this.bucket).download(storagePath);
    if (error) throw error;
    const arrayBuffer = await data.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  // --- Reactions ---
  async toggleReaction({ message_id, room_id, participant_id, emoji }) {
    const { data: existing, error: findErr } = await this.client
      .from('reactions')
      .select('*')
      .eq('message_id', message_id)
      .eq('participant_id', participant_id)
      .eq('emoji', emoji)
      .maybeSingle();
    if (findErr) throw findErr;

    if (existing) {
      const { error } = await this.client.from('reactions').delete().eq('id', existing.id);
      if (error) throw error;
      return { added: false };
    }
    const { error } = await this.client
      .from('reactions')
      .insert({ message_id, room_id, participant_id, emoji });
    if (error) throw error;
    return { added: true };
  }

  async listReactionsByMessageIds(messageIds) {
    if (!messageIds || messageIds.length === 0) return [];
    const { data, error } = await this.client
      .from('reactions')
      .select('*')
      .in('message_id', messageIds);
    if (error) throw error;
    return data || [];
  }

  // --- Invitations ---
  async createInvitation(data) {
    const { data: created, error } = await this.client.from('invitations').insert(data).select().single();
    if (error) throw error;
    return created;
  }

  async getInvitationByCode(code) {
    const { data, error } = await this.client
      .from('invitations')
      .select('*')
      .eq('invite_code', code)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async listInvitations(roomId) {
    const { data, error } = await this.client
      .from('invitations')
      .select('*')
      .eq('room_id', roomId)
      .order('created_at', { ascending: false });
    if (error) throw error;
    return data || [];
  }

  async updateInvitation(id, patch) {
    const { data, error } = await this.client.from('invitations').update(patch).eq('id', id).select().single();
    if (error) throw error;
    return data;
  }

  // --- Call Sessions ---
  async createCallSession(data) {
    const { data: created, error } = await this.client.from('call_sessions').insert(data).select().single();
    if (error) throw error;
    return created;
  }

  async getActiveCallSession(roomId) {
    const { data, error } = await this.client
      .from('call_sessions')
      .select('*')
      .eq('room_id', roomId)
      .eq('status', 'active')
      .order('started_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return data;
  }

  async updateCallSession(id, patch) {
    const { data, error } = await this.client.from('call_sessions').update(patch).eq('id', id).select().single();
    if (error) throw error;
    return data;
  }

  // --- Reports ---
  async createReport(data) {
    const { data: created, error } = await this.client.from('reports').insert(data).select().single();
    if (error) throw error;
    return created;
  }

  // --- Web Push Subscriptions ---
  async savePushSubscription({ session_id, endpoint, p256dh, auth }) {
    const { data, error } = await this.client
      .from('push_subscriptions')
      .upsert({ session_id, endpoint, p256dh, auth }, { onConflict: 'endpoint' })
      .select()
      .single();
    if (error) {
      if (error.code === '42P01' || error.code === 'PGRST205') return null;
      throw error;
    }
    return data;
  }

  async deletePushSubscription(endpoint) {
    const { error } = await this.client.from('push_subscriptions').delete().eq('endpoint', endpoint);
    if (error && error.code !== '42P01' && error.code !== 'PGRST205') throw error;
    return true;
  }

  async listPushSubscriptionsBySessionIds(sessionIds) {
    if (!sessionIds || sessionIds.length === 0) return [];
    const { data, error } = await this.client
      .from('push_subscriptions')
      .select('*')
      .in('session_id', sessionIds);
    if (error) {
      if (error.code === '42P01' || error.code === 'PGRST205') return [];
      throw error;
    }
    return data || [];
  }
}

module.exports = SupabaseAdapter;
