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
    this.startedAt = 0;

    this.bindDom();
  }

  bindDom() {
    this.overlay = document.getElementById('call-overlay');
    this.gridEl = document.getElementById('call-grid');
    this.durationEl = document.getElementById('call-duration');
    this.roomLabelEl = document.getElementById('call-room-label');
    this.incomingModal = document.getElementById('incoming-call-modal');
    this.incomingSub = document.getElementById('incoming-call-subtitle');
    this.banner = document.getElementById('active-call-banner');
    this.bannerLabel = document.getElementById('active-call-banner-label');

    this.muteBtn = document.getElementById('btn-call-mute');
    this.camBtn = document.getElementById('btn-call-camera');
    this.switchCamBtn = document.getElementById('btn-call-switch-camera');
    this.screenBtn = document.getElementById('btn-call-screenshare');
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
      const { call } = await emitWithAck('call:start', { roomId: room.id, callType });
      this.enterCallOverlay(call, room.name);
      this.renderTiles();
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

  async acceptCall(call) {
    const { room } = this.getState();
    if (!room || !call) return;
    try {
      await this.loadIceServers();
      await this.acquireMedia(call.call_type);
      const res = await emitWithAck('call:join', { roomId: room.id, callId: call.id });
      this.enterCallOverlay(res.call, room.name);
      this.renderTiles();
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
    this.banner.classList.add('hidden');
    this.roomLabelEl.textContent = `${roomName} · ${call.call_type === 'video' ? 'Video' : 'Voice'}`;
    this.overlay.classList.remove('hidden');
    this.startedAt = Date.now();
    this.durationEl.textContent = '00:00';
    this.durationTimer = setInterval(() => {
      const secs = Math.floor((Date.now() - this.startedAt) / 1000);
      const m = String(Math.floor(secs / 60)).padStart(2, '0');
      const s = String(secs % 60).padStart(2, '0');
      this.durationEl.textContent = `${m}:${s}`;
    }, 1000);
  }

  createPeerConnection(peerId, displayName) {
    if (this.peers.has(peerId)) return this.peers.get(peerId);

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const remoteStream = new MediaStream();
    const peerEntry = { pc, stream: remoteStream, displayName, pendingCandidates: [], iceState: 'connecting' };
    this.peers.set(peerId, peerEntry);

    if (this.localStream) {
      for (const track of this.localStream.getTracks()) {
        pc.addTrack(track, this.localStream);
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

  async onParticipantJoined({ participantId, displayName }) {
    if (!this.activeCall) return;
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
    this.muteBtn.innerHTML = `<span class="icon">${iconSvg(this.isMuted ? 'mic-off' : 'mic')}</span>`;
    this.camBtn.innerHTML = `<span class="icon">${iconSvg(this.isCameraOff ? 'video-off' : 'video')}</span>`;
  }

  renderTiles() {
    this.gridEl.innerHTML = '';
    const { participant } = this.getState();

    // Local tile
    const localTile = document.createElement('div');
    localTile.className = 'call-tile';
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

    const localLabel = document.createElement('div');
    localLabel.className = 'call-tile-label';
    localLabel.textContent = `${participant?.display_name || 'You'} (You)`;
    localTile.appendChild(localLabel);
    this.gridEl.appendChild(localTile);

    // Remote tiles
    for (const [, peer] of this.peers.entries()) {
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
    for (const { pc } of this.peers.values()) {
      pc.close();
    }
    this.peers.clear();
    this.cleanupMedia();
    this.activeCall = null;
    this.overlay.classList.add('hidden');
  }
}
