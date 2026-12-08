// QuietRoom API Client with timeouts and clean error handling

export class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

export function getStoredSessionToken() {
  return localStorage.getItem('quietroom_session_token') || '';
}

export function setStoredSessionToken(token) {
  if (token) localStorage.setItem('quietroom_session_token', token);
}

export async function apiFetch(path, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const headers = { ...(options.headers || {}) };
  const token = getStoredSessionToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  if (!(options.body instanceof FormData) && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  try {
    const res = await fetch(path, {
      ...options,
      headers,
      signal: controller.signal,
    });
    const contentType = res.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await res.json() : await res.arrayBuffer();
    if (!res.ok) {
      const msg = (data && data.error) || `Request failed (${res.status})`;
      throw new ApiError(msg, res.status);
    }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new ApiError('Request timed out. Please check your connection and try again.', 408);
    }
    if (err instanceof ApiError) throw err;
    throw new ApiError('Unable to reach the server. Please check your network connection.', 0);
  } finally {
    clearTimeout(timer);
  }
}
