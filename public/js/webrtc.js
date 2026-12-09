// QuietRoom WebRTC Voice & Video Calling (1:1 & Group Mesh)

import { apiFetch } from './api.js';
import { getSocket, emitWithAck } from './socket.js';
import { iconSvg, showToast, startRingtone, stopRingtone, playCallConnectSound, playCallEndSound } from './ui.js';

export class WebRtcController {
  constructor({ getState }) {
    this.getState = getState;
    this.localStream = null;
    this.screenStream = null;
    this.peers = new Map(); // participantId -> { pc, stream, displayName }
    this.iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
    this.activeCall = null;
    this.pendingIncoming = null;
    this.isMuted = false;
    this.isCameraOff = false;
    this.facingMode = 'user';
    this.durationTimer = null;
    this.statsTimer = null;
    this.startedAt = 0;
    this.role = 'speaker';
    this.handRaised = false;
    this.stage = { maxSpeakers: 8, listeners: [], raisedHands: [] };
    this.overallQuality = null; // 'good' | 'fair' | 'poor'
    this.poorSamples = 0;
    this.autoAudioFallbackDone = false;

    this.bindDom();
  }

  bindDom() {
    this.overlay = document.getElementById('call-overlay');
    this.gridEl = document.getElementById('call-grid');
    this.durationEl = document.getElementById('call-duration');
    this.roomLabelEl = document.getElementById('call-room-label');
    this.qualityBadgeEl = document.getElementById('call-quality-badge');
    this.roleBadgeEl = document.getElementById('call-role-badge');
    this.qualityNoticeEl = document.getElementById('call-quality-notice');
    this.qualityNoticeTextEl = document.getElementById('call-quality-notice-text');
    this.stageBarEl = document.getElementById('call-stage-bar');
    this.incomingModal = document.getElementById('incoming-call-modal');
    this.incomingSub = document.getElementById('incoming-call-subtitle');
    this.banner = document.getElementById('active-call-banner');
    this.bannerLabel = document.getElementById('active-call-banner-label');

    this.muteBtn = document.getElementById('btn-call-mute');
    this.camBtn = document.getElementById('btn-call-camera');
    this.switchCamBtn = document.getElementById('btn-call-switch-camera');
    this.screenBtn = document.getElementById('btn-call-screenshare');
    this.handBtn = document.getElementById('btn-call-hand');
    this.stageToggleBtn = document.getElementById('btn-call-stage-toggle');
    this.stageToggleLabelEl = document.getElementById('call-stage-toggle-label');
    this.endBtn = document.getElementById('btn-call-end');

    document.getElementById('btn-start-audio-call').addEventListener('click', () => this.startCall('audio'));
    document.getElementById('btn-start-video-call').addEventListener('click', () => this.startCall('video'));
    document.getElementById('btn-join-ongoing-call').addEventListener('click', () => {
      if (this.pendingIncoming) this.acceptCall(this.pendingIncoming);
    });
    document.getElementById('btn-accept-call').addEventListener('click', () => {
      stopRingtone();
      this.incomingModal.classList.add('hidden');
      if (this.pendingIncoming) this.acceptCall(this.pendingIncoming);
    });
    document.getElementById('btn-decline-call').addEventListener('click', () => {
      stopRingtone();
      this.incomingModal.classList.add('hidden');
      if (this.pendingIncoming) {
        const { room } = this.getState();
        getSocket()?.emit('call:decline', { roomId: room.id, callId: this.pendingIncoming.id });
      }
    });

    this.muteBtn.addEventListener('click', () => this.toggleMute());
    this.camBtn.addEventListener('click', () => this.toggleCamera());
    this.switchCamBtn.addEventListener('click', () => this.switchCamera());
    this.screenBtn.addEventListener('click', () => this.toggleScreenShare());
    this.handBtn?.addEventListener('click', () => this.toggleHand());
    this.stageToggleBtn?.addEventListener('click', () => this.toggleStageMode());
    document.getElementById('btn-call-restore-video')?.addEventListener('click', () => this.restoreVideoFromFallback());
    document.getElementById('btn-call-dismiss-notice')?.addEventListener('click', () => {
      this.qualityNoticeEl?.classList.add('hidden');
    });
    this.endBtn.addEventListener('click', () => this.leaveCall());
  }

  async loadIceServers() {
    try {
      const data = await apiFetch('/api/ice-servers');
      if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
        this.iceServers = data.iceServers;
      }
    } catch {
      // Fallback to default STUN
    }
  }

  async acquireMedia(callType) {
    const constraints = {
      audio: { echoCancellation: true, noiseSuppression: true },
      video: callType === 'video' ? { facingMode: this.facingMode } : false,
    };
    this.localStream = await navigator.mediaDevices.getUserMedia(constraints);
    this.isMuted = false;
    this.isCameraOff = callType !== 'video';
    this.updateControlButtons();

    // Show camera switch button on devices with multiple video inputs
    if (callType === 'video' && navigator.mediaDevices?.enumerateDevices) {
      const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
      const videoInputs = devices.filter((d) => d.kind === 'videoinput');
      this.switchCamBtn.classList.toggle('hidden', videoInputs.length < 2);
    } else {
      this.switchCamBtn.classList.add('hidden');
    }

    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.screenBtn.classList.add('hidden');
    } else {
      this.screenBtn.classList.remove('hidden');
    }
  }

  async startCall(callType) {
    const { room } = this.getState();
    if (!room) return;
    if (this.activeCall) return showToast('Already in a call.');

    try {
      await this.loadIceServers();
      await this.acquireMedia(callType);
      const res = await emitWithAck('call:start', { roomId: room.id, callType });
      this.role = res.role || 'speaker';
      this.stage = res.stage || { maxSpeakers: 8, listeners: [], raisedHands: [] };
      this.enterCallOverlay(res.call, room.name);
      this.renderTiles();
      this.renderStageBar();
    } catch (err) {
      this.cleanupMedia();
      showToast(err.message || 'Could not start call. Check camera/microphone permissions.');
    }
  }

  onIncomingCall({ call, initiator }) {
    if (this.activeCall) return;
    this.pendingIncoming = call;
    this.incomingSub.textContent = `${initiator.displayName} started a ${call.call_type} call`;
    this.incomingModal.classList.remove('hidden');
    this.bannerLabel.textContent = `${call.call_type === 'video' ? 'Video' : 'Voice'} call in progress`;
    this.banner.classList.remove('hidden');
    startRingtone();
  }

  syncActiveCallBanner(call) {
    if (!call || this.activeCall) {
      this.banner.classList.add('hidden');
      return;
    }
    this.pendingIncoming = call;
    this.bannerLabel.textContent = `${call.call_type === 'video' ? 'Video' : 'Voice'} call in progress`;
    this.banner.classList.remove('hidden');
  }

  async acceptCall(call, requestedMode = 'speaker') {
    const { room } = this.getState();
    if (!room || !call) return;
    try {
      await this.loadIceServers();
      const speakerCap = this.stage?.maxSpeakers || 8;
      const activeCount = Array.isArray(call.active_participants) ? call.active_participants.length : 0;
      const willBeListener = requestedMode === 'listener' || activeCount >= speakerCap;

      if (!willBeListener) {
        await this.acquireMedia(call.call_type);
      } else {
        this.isMuted = true;
        this.isCameraOff = true;
      }

      const res = await emitWithAck('call:join', {
        roomId: room.id,
        callId: call.id,
        mode: willBeListener ? 'listener' : 'speaker',
      });
      this.role = res.role || 'speaker';
      this.stage = res.stage || { maxSpeakers: 8, listeners: [], raisedHands: [] };

      if (this.role === 'listener' && this.localStream) {
        // Server assigned listener (e.g. race on speaker cap)
        this.cleanupMedia();
        this.isMuted = true;
        this.isCameraOff = true;
      }

      this.enterCallOverlay(res.call, room.name);
      this.updateControlButtons();
      this.renderTiles();
      this.renderStageBar();

      if (res.reason === 'mesh_cap') {
        showToast(`Active speaker limit (${this.stage.maxSpeakers}) reached — joined as listener.`);
      }
    } catch (err) {
      this.cleanupMedia();
      showToast(err.message || 'Failed to join call.');
    }
  }

  enterCallOverlay(call, roomName) {
    stopRingtone();
    playCallConnectSound();
    this.activeCall = call;
    this.pendingIncoming = null;
    this.handRaised = false;
    this.poorSamples = 0;
    this.autoAudioFallbackDone = false;
    this.overallQuality = null;
    this.qualityNoticeEl?.classList.add('hidden');
    this.banner.classList.add('hidden');
    this.roomLabelEl.textContent = `${roomName} · ${call.call_type === 'video' ? 'Video' : 'Voice'}`;
    this.overlay.classList.remove('hidden');
    this.updateControlButtons();
    this.startedAt = Date.now();
    this.durationEl.textContent = '00:00';
    this.durationTimer = setInterval(() => {
      const secs = Math.floor((Date.now() - this.startedAt) / 1000);
      const m = String(Math.floor(secs / 60)).padStart(2, '0');
      const s = String(secs % 60).padStart(2, '0');
      this.durationEl.textContent = `${m}:${s}`;
    }, 1000);
    this.startStatsMonitor();
  }

  createPeerConnection(peerId, displayName) {
    if (this.peers.has(peerId)) return this.peers.get(peerId);

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const remoteStream = new MediaStream();
    const peerEntry = {
      pc,
      stream: remoteStream,
      displayName,
      pendingCandidates: [],
      iceState: 'connecting',
      quality: null,
      rttMs: null,
      lossPct: null,
      prevPacketsLost: 0,
      prevPacketsReceived: 0,
    };
    this.peers.set(peerId, peerEntry);

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
    } else if (pc.addTransceiver) {
      pc.addTransceiver('audio', { direction: 'recvonly' });
      if (this.activeCall?.call_type === 'video') {
        pc.addTransceiver('video', { direction: 'recvonly' });
      }
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        const { room } = this.getState();
        getSocket()?.emit('call:signal', {
          roomId: room.id,
          toParticipantId: peerId,
          signal: { type: 'ice-candidate', candidate: event.candidate },
        });
      }
    };

    pc.ontrack = (event) => {
      const tracks = event.streams?.[0]?.getTracks() || [event.track];
      for (const t of tracks) {
        if (t && !remoteStream.getTracks().some((existing) => existing.id === t.id)) {
          remoteStream.addTrack(t);
          t.onunmute = () => this.renderTiles();
          t.onended = () => this.renderTiles();
        }
      }
      this.renderTiles();
    };

    pc.oniceconnectionstatechange = () => {
      peerEntry.iceState = pc.iceConnectionState;
      if (pc.iceConnectionState === 'failed') {
        pc.restartIce?.();
      } else if (pc.iceConnectionState === 'closed') {
        this.removePeer(peerId);
        return;
      }
      this.renderTiles();
    };

    this.renderTiles();
    return peerEntry;
  }

  async flushPendingCandidates(peer) {
    while (peer.pendingCandidates.length > 0) {
      const cand = peer.pendingCandidates.shift();
      await peer.pc.addIceCandidate(new RTCIceCandidate(cand)).catch(() => {});
    }
  }

  async onParticipantJoined({ participantId, displayName, role, stage }) {
    if (!this.activeCall) return;
    if (stage) this.stage = stage;
    if (role === 'speaker' && this.activeCall.active_participants && !this.activeCall.active_participants.includes(participantId)) {
      this.activeCall.active_participants.push(participantId);
    }
    this.renderStageBar();
    if (role === 'listener' && this.role === 'listener') {
      return;
    }
    const { pc } = this.createPeerConnection(participantId, displayName);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const { room } = this.getState();
    getSocket()?.emit('call:signal', {
      roomId: room.id,
      toParticipantId: participantId,
      signal: { type: 'offer', sdp: pc.localDescription },
    });
  }

  async onSignal({ fromParticipantId, fromDisplayName, signal }) {
    if (!this.activeCall) return;
    const peer = this.createPeerConnection(fromParticipantId, fromDisplayName);
    const { pc } = peer;

    if (signal.type === 'offer') {
      await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      await this.flushPendingCandidates(peer);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      const { room } = this.getState();
      getSocket()?.emit('call:signal', {
        roomId: room.id,
        toParticipantId: fromParticipantId,
        signal: { type: 'answer', sdp: pc.localDescription },
      });
    } else if (signal.type === 'answer') {
      await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
      await this.flushPendingCandidates(peer);
    } else if (signal.type === 'ice-candidate' && signal.candidate) {
      if (pc.remoteDescription && pc.remoteDescription.type) {
        await pc.addIceCandidate(new RTCIceCandidate(signal.candidate)).catch(() => {});
      } else {
        peer.pendingCandidates.push(signal.candidate);
      }
    }
  }

  removePeer(participantId) {
    const entry = this.peers.get(participantId);
    if (entry) {
      entry.pc.close();
      this.peers.delete(participantId);
      this.renderTiles();
    }
  }

  onCallEnded() {
    stopRingtone();
    this.pendingIncoming = null;
    this.incomingModal.classList.add('hidden');
    this.banner.classList.add('hidden');
    if (this.activeCall) {
      playCallEndSound();
      showToast('Call ended.');
      this.cleanupCall();
    }
  }

  toggleMute() {
    if (!this.localStream) return;
    this.isMuted = !this.isMuted;
    this.localStream.getAudioTracks().forEach((t) => {
      t.enabled = !this.isMuted;
    });
    this.updateControlButtons();
  }

  async toggleCamera() {
    if (!this.localStream) return;
    const videoTracks = this.localStream.getVideoTracks();
    if (videoTracks.length === 0) {
      // Upgrade audio call to include video
      try {
        const camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: this.facingMode } });
        const track = camStream.getVideoTracks()[0];
        this.localStream.addTrack(track);
        const { room } = this.getState();
        for (const [peerId, { pc }] of this.peers.entries()) {
          pc.addTrack(track, this.localStream);
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          getSocket()?.emit('call:signal', {
            roomId: room.id,
            toParticipantId: peerId,
            signal: { type: 'offer', sdp: pc.localDescription },
          });
        }
        this.isCameraOff = false;
      } catch {
        return showToast('Camera unavailable.');
      }
    } else {
      this.isCameraOff = !this.isCameraOff;
      videoTracks.forEach((t) => {
        t.enabled = !this.isCameraOff;
      });
    }
    this.updateControlButtons();
    this.renderTiles();
  }

  async switchCamera() {
    if (!this.localStream) return;
    this.facingMode = this.facingMode === 'user' ? 'environment' : 'user';
    try {
      const newStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: this.facingMode } });
      const newTrack = newStream.getVideoTracks()[0];
      const oldTrack = this.localStream.getVideoTracks()[0];
      if (oldTrack) {
        this.localStream.removeTrack(oldTrack);
        oldTrack.stop();
      }
      this.localStream.addTrack(newTrack);
      for (const { pc } of this.peers.values()) {
        const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
        if (sender) await sender.replaceTrack(newTrack);
      }
      this.renderTiles();
    } catch {
      showToast('Unable to switch camera.');
    }
  }

  async toggleScreenShare() {
    if (this.screenStream) {
      this.screenStream.getTracks().forEach((t) => t.stop());
      this.screenStream = null;
      const camTrack = this.localStream?.getVideoTracks()[0] || null;
      for (const { pc } of this.peers.values()) {
        const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
        if (sender && camTrack) await sender.replaceTrack(camTrack);
      }
      this.renderTiles();
      return;
    }
    try {
      this.screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const screenTrack = this.screenStream.getVideoTracks()[0];
      screenTrack.onended = () => this.toggleScreenShare();
      for (const { pc } of this.peers.values()) {
        const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
        if (sender) await sender.replaceTrack(screenTrack);
        else pc.addTrack(screenTrack, this.screenStream);
      }
      this.renderTiles();
    } catch {
      // User cancelled screen share
    }
  }

  updateControlButtons() {
    const isListener = this.role === 'listener';
    this.muteBtn.disabled = isListener;
    this.camBtn.disabled = isListener;
    this.screenBtn.disabled = isListener;
    this.muteBtn.classList.toggle('hidden', isListener);
    this.camBtn.classList.toggle('hidden', isListener);
    this.screenBtn.classList.toggle('hidden', isListener || !navigator.mediaDevices?.getDisplayMedia);
    if (isListener) this.switchCamBtn.classList.add('hidden');

    this.muteBtn.innerHTML = `<span class="icon">${iconSvg(this.isMuted ? 'mic-off' : 'mic')}</span>`;
    this.camBtn.innerHTML = `<span class="icon">${iconSvg(this.isCameraOff ? 'video-off' : 'video')}</span>`;

    if (this.handBtn) {
      this.handBtn.classList.toggle('btn-hand-active', this.handRaised);
      this.handBtn.setAttribute('aria-pressed', String(this.handRaised));
    }
    if (this.roleBadgeEl) {
      this.roleBadgeEl.classList.toggle('hidden', !isListener);
    }
    if (this.stageToggleBtn && this.stageToggleLabelEl) {
      const canJoinStage = isListener && (this.activeCall?.active_participants?.length || 0) < (this.stage?.maxSpeakers || 8);
      const canStepDown = !isListener && this.peers.size > 0;
      this.stageToggleBtn.classList.toggle('hidden', !canJoinStage && !canStepDown);
      this.stageToggleLabelEl.textContent = isListener ? 'Join Stage' : 'Listen';
    }
  }

  renderQualityBars(quality) {
    if (!quality) return '';
    return `<span class="signal-bars signal-${quality}" aria-hidden="true"><i></i><i></i><i></i></span>`;
  }

  startStatsMonitor() {
    this.stopStatsMonitor();
    this.statsTimer = setInterval(() => this.pollNetworkStats(), 3000);
  }

  stopStatsMonitor() {
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    this.qualityBadgeEl?.classList.add('hidden');
  }

  async pollNetworkStats() {
    if (!this.activeCall || this.peers.size === 0) {
      this.qualityBadgeEl?.classList.add('hidden');
      return;
    }

    let worstRank = 0; // 0: good, 1: fair, 2: poor
    let worstRtt = null;
    let worstLoss = null;
    let changed = false;

    for (const peer of this.peers.values()) {
      if (!peer.pc || typeof peer.pc.getStats !== 'function') continue;
      try {
        const stats = await peer.pc.getStats();
        let rttMs = null;
        let packetsLostDelta = 0;
        let packetsRecvDelta = 0;

        stats.forEach((report) => {
          if (report.type === 'candidate-pair' && (report.nominated || report.state === 'succeeded')) {
            if (typeof report.currentRoundTripTime === 'number') {
              rttMs = Math.round(report.currentRoundTripTime * 1000);
            }
          } else if (report.type === 'inbound-rtp' && (report.kind === 'audio' || report.kind === 'video')) {
            const lost = report.packetsLost || 0;
            const recv = report.packetsReceived || 0;
            if (peer.prevPacketsReceived > 0) {
              packetsLostDelta += Math.max(0, lost - peer.prevPacketsLost);
              packetsRecvDelta += Math.max(0, recv - peer.prevPacketsReceived);
            }
            peer.prevPacketsLost = lost;
            peer.prevPacketsReceived = recv;
          }
        });

        const totalPkts = packetsLostDelta + packetsRecvDelta;
        const lossPct = totalPkts > 0 ? Math.round((packetsLostDelta / totalPkts) * 1000) / 10 : 0;

        let quality = 'good';
        let rank = 0;
        if ((rttMs !== null && rttMs > 400) || lossPct >= 8) {
          quality = 'poor';
          rank = 2;
        } else if ((rttMs !== null && rttMs >= 180) || lossPct >= 3) {
          quality = 'fair';
          rank = 1;
        }

        if (peer.quality !== quality || peer.rttMs !== rttMs || peer.lossPct !== lossPct) {
          peer.quality = quality;
          peer.rttMs = rttMs;
          peer.lossPct = lossPct;
          changed = true;
        }

        if (rank >= worstRank) {
          worstRank = rank;
          worstRtt = rttMs;
          worstLoss = lossPct;
        }
      } catch {
        // Ignore transient getStats failure
      }
    }

    const overall = worstRank === 2 ? 'poor' : worstRank === 1 ? 'fair' : 'good';
    this.overallQuality = overall;
    this.updateQualityBadge(overall, worstRtt, worstLoss);

    if (overall === 'poor') {
      this.poorSamples += 1;
      if (this.poorSamples >= 2) {
        this.handleAutoAudioFallback();
      }
    } else {
      this.poorSamples = 0;
    }

    if (changed) this.renderTiles();
  }

  updateQualityBadge(quality, rttMs, lossPct) {
    if (!this.qualityBadgeEl) return;
    const labelMap = { good: 'Good', fair: 'Fair', poor: 'Weak' };
    const rttText = rttMs !== null ? ` · ${rttMs}ms` : '';
    const lossText = lossPct !== null && lossPct > 0 ? ` · ${lossPct}% loss` : '';
    this.qualityBadgeEl.className = `call-quality-badge quality-${quality}`;
    this.qualityBadgeEl.innerHTML = `${this.renderQualityBars(quality)}<span>${labelMap[quality]}${rttText}</span>`;
    this.qualityBadgeEl.title = `Network quality: ${labelMap[quality]}${rttText}${lossText}`;
  }

  handleAutoAudioFallback() {
    if (this.autoAudioFallbackDone || this.role === 'listener' || !this.localStream || this.screenStream) return;
    const videoTracks = this.localStream.getVideoTracks();
    const hasActiveVideo = videoTracks.some((t) => t.enabled);
    if (!hasActiveVideo) return;

    this.autoAudioFallbackDone = true;
    this.isCameraOff = true;
    videoTracks.forEach((t) => {
      t.enabled = false;
    });
    this.updateControlButtons();
    this.renderTiles();
    if (this.qualityNoticeEl && this.qualityNoticeTextEl) {
      this.qualityNoticeTextEl.textContent = 'Weak connection detected — switched to audio-only to preserve voice clarity.';
      this.qualityNoticeEl.classList.remove('hidden');
    }
    showToast('Switched to audio-only due to weak connection.');
  }

  restoreVideoFromFallback() {
    this.qualityNoticeEl?.classList.add('hidden');
    this.poorSamples = 0;
    this.autoAudioFallbackDone = false;
    if (this.isCameraOff) {
      this.toggleCamera();
    }
  }

  async toggleHand() {
    const { room } = this.getState();
    if (!this.activeCall || !room) return;
    try {
      const res = await emitWithAck('call:hand-toggle', {
        roomId: room.id,
        callId: this.activeCall.id,
        raised: !this.handRaised,
      });
      this.handRaised = Boolean(res.raised);
      if (res.stage) this.stage = res.stage;
      this.updateControlButtons();
      this.renderTiles();
      this.renderStageBar();
    } catch (err) {
      showToast(err.message || 'Could not update hand state.');
    }
  }

  async toggleStageMode() {
    const { room } = this.getState();
    if (!this.activeCall || !room) return;
    if (this.role === 'speaker') {
      try {
        const res = await emitWithAck('call:step-down', {
          roomId: room.id,
          callId: this.activeCall.id,
        });
        this.role = 'listener';
        this.stage = res.stage || this.stage;
        this.cleanupMedia();
        for (const { pc } of this.peers.values()) {
          pc.getSenders().forEach((s) => {
            if (s.track) pc.removeTrack(s);
          });
        }
        this.isMuted = true;
        this.isCameraOff = true;
        this.updateControlButtons();
        this.renderTiles();
        this.renderStageBar();
        showToast('Moved to listener mode.');
      } catch (err) {
        showToast(err.message || 'Could not switch to listener mode.');
      }
    } else {
      try {
        await this.acquireMedia('audio');
        const res = await emitWithAck('call:join', {
          roomId: room.id,
          callId: this.activeCall.id,
          mode: 'speaker',
        });
        this.role = res.role || 'speaker';
        this.stage = res.stage || this.stage;
        if (this.role === 'speaker') {
          await this.attachLocalTracksAndRenegotiate();
          showToast('Joined the stage as speaker.');
        } else {
          this.cleanupMedia();
          showToast('Stage is currently full.');
        }
        this.updateControlButtons();
        this.renderTiles();
        this.renderStageBar();
      } catch (err) {
        this.cleanupMedia();
        showToast(err.message || 'Could not join stage.');
      }
    }
  }

  async attachLocalTracksAndRenegotiate() {
    const { room } = this.getState();
    if (!this.localStream || !room) return;
    for (const [peerId, { pc }] of this.peers.entries()) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
      }
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      getSocket()?.emit('call:signal', {
        roomId: room.id,
        toParticipantId: peerId,
        signal: { type: 'offer', sdp: pc.localDescription },
      });
    }
  }

  async promoteParticipant(targetParticipantId) {
    const { room } = this.getState();
    if (!this.activeCall || !room) return;
    try {
      const res = await emitWithAck('call:promote-speaker', {
        roomId: room.id,
        callId: this.activeCall.id,
        targetParticipantId,
      });
      if (res.stage) this.stage = res.stage;
      this.renderStageBar();
    } catch (err) {
      showToast(err.message || 'Could not promote participant.');
    }
  }

  onHandUpdated({ participantId, displayName, raised, stage }) {
    if (!this.activeCall) return;
    if (stage) this.stage = stage;
    const { participant } = this.getState();
    if (participant && participantId === participant.id) {
      this.handRaised = Boolean(raised);
      this.updateControlButtons();
    } else if (raised) {
      showToast(`${displayName} raised their hand.`);
    }
    this.renderTiles();
    this.renderStageBar();
  }

  onStageUpdated({ activeParticipants, stage }) {
    if (!this.activeCall) return;
    if (Array.isArray(activeParticipants)) {
      this.activeCall.active_participants = activeParticipants;
    }
    if (stage) this.stage = stage;
    this.updateControlButtons();
    this.renderTiles();
    this.renderStageBar();
  }

  async onStagePromoted({ stage }) {
    if (!this.activeCall) return;
    if (stage) this.stage = stage;
    try {
      await this.acquireMedia('audio');
      this.role = 'speaker';
      this.handRaised = false;
      await this.attachLocalTracksAndRenegotiate();
      this.updateControlButtons();
      this.renderTiles();
      this.renderStageBar();
      showToast('You were invited to speak on stage.');
    } catch {
      showToast('Promoted to stage, but microphone access was denied.');
    }
  }

  renderStageBar() {
    if (!this.stageBarEl || !this.activeCall) return;
    const listeners = this.stage?.listeners || [];
    const raisedHands = this.stage?.raisedHands || [];
    const speakersCount = this.activeCall.active_participants?.length || 1;
    const maxSpeakers = this.stage?.maxSpeakers || 8;

    if (listeners.length === 0 && raisedHands.length === 0 && speakersCount < maxSpeakers - 1) {
      this.stageBarEl.classList.add('hidden');
      this.stageBarEl.innerHTML = '';
      return;
    }

    const { participant } = this.getState();
    const canManageStage =
      participant?.role === 'owner' || this.activeCall.initiator_participant_id === participant?.id;

    this.stageBarEl.classList.remove('hidden');
    this.stageBarEl.innerHTML = '';

    const summary = document.createElement('span');
    summary.className = 'call-stage-summary';
    summary.textContent = `Stage ${speakersCount}/${maxSpeakers}${listeners.length ? ` · ${listeners.length} listening` : ''}`;
    this.stageBarEl.appendChild(summary);

    for (const hand of raisedHands) {
      const chip = document.createElement('div');
      chip.className = 'call-hand-chip';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = `${hand.displayName} raised hand`;
      chip.appendChild(nameSpan);

      const isListener = listeners.some((l) => l.participantId === hand.participantId);
      if (canManageStage && isListener && speakersCount < maxSpeakers) {
        const promoteBtn = document.createElement('button');
        promoteBtn.type = 'button';
        promoteBtn.className = 'btn btn-xs btn-primary';
        promoteBtn.textContent = 'Invite to Stage';
        promoteBtn.addEventListener('click', () => this.promoteParticipant(hand.participantId));
        chip.appendChild(promoteBtn);
      }
      this.stageBarEl.appendChild(chip);
    }
  }

  renderTiles() {
    this.gridEl.innerHTML = '';
    const { participant } = this.getState();
    const raisedSet = new Set((this.stage?.raisedHands || []).map((h) => h.participantId));

    // Local tile (shown for speakers; compact listener card if listener)
    const localTile = document.createElement('div');
    localTile.className = `call-tile${this.role === 'listener' ? ' call-tile-listener' : ''}`;
    const localStreamToShow = this.screenStream || this.localStream;
    const hasLocalVideo = localStreamToShow && localStreamToShow.getVideoTracks().some((t) => t.enabled);

    if (hasLocalVideo) {
      const localVideo = document.createElement('video');
      localVideo.autoplay = true;
      localVideo.muted = true;
      localVideo.playsInline = true;
      localVideo.srcObject = localStreamToShow;
      localVideo.play().catch(() => {});
      localTile.appendChild(localVideo);
    } else {
      const avatar = document.createElement('div');
      avatar.className = 'call-avatar';
      avatar.textContent = (participant?.display_name || 'Y').slice(0, 1).toUpperCase();
      localTile.appendChild(avatar);
    }

    if (this.handRaised || (participant && raisedSet.has(participant.id))) {
      const handBadge = document.createElement('div');
      handBadge.className = 'call-tile-hand';
      handBadge.innerHTML = `<span class="icon">${iconSvg('hand')}</span>`;
      handBadge.title = 'Hand raised';
      localTile.appendChild(handBadge);
    }

    const localLabel = document.createElement('div');
    localLabel.className = 'call-tile-label';
    localLabel.textContent = `${participant?.display_name || 'You'} (You${this.role === 'listener' ? ' · Listener' : ''})`;
    localTile.appendChild(localLabel);
    this.gridEl.appendChild(localTile);

    // Remote tiles
    for (const [peerId, peer] of this.peers.entries()) {
      const tile = document.createElement('div');
      tile.className = 'call-tile';
      const video = document.createElement('video');
      video.autoplay = true;
      video.playsInline = true;
      video.srcObject = peer.stream;
      video.play().catch(() => {});
      tile.appendChild(video);

      const hasRemoteVideo = peer.stream.getVideoTracks().length > 0;
      if (!hasRemoteVideo) {
        const avatar = document.createElement('div');
        avatar.className = 'call-avatar';
        avatar.textContent = (peer.displayName || 'P').slice(0, 1).toUpperCase();
        tile.appendChild(avatar);
      }

      if (peer.quality) {
        const qEl = document.createElement('div');
        qEl.className = `call-tile-quality quality-${peer.quality}`;
        qEl.innerHTML = this.renderQualityBars(peer.quality);
        qEl.title = peer.rttMs !== null ? `RTT ${peer.rttMs}ms` : `Signal: ${peer.quality}`;
        tile.appendChild(qEl);
      }

      if (raisedSet.has(peerId)) {
        const handBadge = document.createElement('div');
        handBadge.className = 'call-tile-hand';
        handBadge.innerHTML = `<span class="icon">${iconSvg('hand')}</span>`;
        handBadge.title = 'Hand raised';
        tile.appendChild(handBadge);
      }

      const label = document.createElement('div');
      label.className = 'call-tile-label';
      const stateSuffix = peer.iceState === 'connected' || peer.iceState === 'completed'
        ? ''
        : ` · ${peer.iceState === 'failed' ? 'Connection failed' : 'Connecting...'}`;
      label.textContent = `${peer.displayName || 'Participant'}${stateSuffix}`;
      tile.appendChild(label);
      this.gridEl.appendChild(tile);
    }
  }

  leaveCall() {
    stopRingtone();
    const { room } = this.getState();
    if (this.activeCall && room) {
      playCallEndSound();
      getSocket()?.emit('call:leave', { roomId: room.id, callId: this.activeCall.id });
    }
    this.cleanupCall();
  }

  cleanupMedia() {
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
    this.screenStream = null;
  }

  cleanupCall() {
    clearInterval(this.durationTimer);
    this.durationTimer = null;
    this.stopStatsMonitor();
    for (const { pc } of this.peers.values()) {
      pc.close();
    }
    this.peers.clear();
    this.cleanupMedia();
    this.activeCall = null;
    this.role = 'speaker';
    this.handRaised = false;
    this.stage = { maxSpeakers: 8, listeners: [], raisedHands: [] };
    this.poorSamples = 0;
    this.autoAudioFallbackDone = false;
    this.qualityNoticeEl?.classList.add('hidden');
    this.stageBarEl?.classList.add('hidden');
    this.overlay.classList.add('hidden');
  }
}
