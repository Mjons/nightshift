// One small wrapper around fetch for /api/*, plus the live change stream.

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || 'Something went wrong.');
    this.status = status;
    this.code = code || 'error';
  }
}

async function request(method, path, body) {
  const headers = { Accept: 'application/json' };
  // The server refuses non-GET requests without this header (CSRF guard).
  if (method !== 'GET') headers['X-Nightshift'] = '1';
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'network', 'Could not reach Nightshift. Is it running?');
  }

  let data = null;
  const text = await res.text();
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    throw new ApiError(res.status, data?.error, data?.message || `Request failed (${res.status}).`);
  }
  return data ?? {};
}

export const api = {
  state: () => request('GET', '/api/state'),
  setup: (name, password) => request('POST', '/api/setup', { name, password }),
  login: (password) => request('POST', '/api/login', { password }),
  logout: () => request('POST', '/api/logout'),
  thread: () => request('GET', '/api/thread'),
  nameChief: (name) => request('POST', '/api/chief/name', { name }),
  message: (text) => request('POST', '/api/chief/message', { text }),
  brief: (id) => request('GET', `/api/briefs/${encodeURIComponent(id)}`),
  patchBrief: (id, fields) => request('PATCH', `/api/briefs/${encodeURIComponent(id)}`, fields),
  confirmBrief: (id) => request('POST', `/api/briefs/${encodeURIComponent(id)}/confirm`),
  inbox: () => request('GET', '/api/inbox'),
  inboxItem: (id) => request('GET', `/api/inbox/${encodeURIComponent(id)}`),
  resolve: (id, payload) => request('POST', `/api/inbox/${encodeURIComponent(id)}/resolve`, payload),
  events: (limit = 100) => request('GET', `/api/events?limit=${limit}`),
};

// Subscribes to /api/stream. Calls onChange(kinds) on every `change` event.
// EventSource retries on its own for dropped connections, but gives up for good
// on some errors (for example a 401 or a server restart mid-handshake), so we
// also rebuild it ourselves with a gentle backoff. Returns an unsubscribe function.
export function subscribe(onChange, onStatus) {
  let es = null;
  let closed = false;
  let retryTimer = null;
  let delay = 1000;

  const open = () => {
    if (closed) return;
    es = new EventSource('/api/stream', { withCredentials: true });
    es.addEventListener('open', () => {
      delay = 1000;
      onStatus?.('open');
      // Anything may have changed while we were away.
      onChange([]);
    });
    es.addEventListener('change', (e) => {
      let kinds = [];
      try {
        kinds = JSON.parse(e.data)?.kinds || [];
      } catch {
        kinds = [];
      }
      onChange(kinds);
    });
    es.addEventListener('error', () => {
      onStatus?.('error');
      if (es.readyState === EventSource.CLOSED) {
        es.close();
        clearTimeout(retryTimer);
        retryTimer = setTimeout(open, delay);
        delay = Math.min(delay * 2, 15000);
      }
    });
  };

  open();
  return () => {
    closed = true;
    clearTimeout(retryTimer);
    es?.close();
  };
}
