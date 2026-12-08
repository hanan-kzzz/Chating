// QuietRoom Socket.IO Client Wrapper

import { getStoredSessionToken } from './api.js';

let socket = null;

export function connectSocket({ onConnect, onDisconnect, onReconnecting, handlers = {} }) {
  const token = getStoredSessionToken();
  if (!token) return null;

  if (socket) {
    socket.disconnect();
    socket = null;
  }

  socket = window.io({
    auth: { token },
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 8000,
  });

  socket.on('connect', () => {
    onConnect?.(socket);
  });

  socket.on('disconnect', (reason) => {
    onDisconnect?.(reason);
  });

  socket.io.on('reconnect_attempt', () => {
    onReconnecting?.();
  });

  for (const [event, fn] of Object.entries(handlers)) {
    socket.on(event, fn);
  }

  return socket;
}

export function getSocket() {
  return socket;
}

export function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}

export function emitWithAck(event, payload, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    if (!socket || !socket.connected) {
      return reject(new Error('Not connected to server.'));
    }
    const timer = setTimeout(() => reject(new Error('Request timed out.')), timeoutMs);
    socket.emit(event, payload, (res) => {
      clearTimeout(timer);
      if (res && res.ok === false) {
        return reject(new Error(res.error || 'Operation failed.'));
      }
      resolve(res);
    });
  });
}
