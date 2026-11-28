// One small wrapper around fetch for /api/*, plus the live change stream.

export class ApiError extends Error {
  constructor(status, code, message, fromServer = false) {
    super(message || 'Something went wrong.');
    this.status = status;
    this.code = code || 'error';
    // True when the message is the server's own plain sentence, not a generic fallback.
    this.fromServer = fromServer;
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
    const own = typeof data?.message === 'string' && data.message.trim() !== '';
    throw new ApiError(res.status, data?.error, own ? data.message : `Request failed (${res.status}).`, own);
  }
  return data ?? {};
}

export const api = {
  state: () => request('GET', '/api/state'),
  // company = { name, description, template, workspace_dir, red_lines?, web_search } (CONTRACTS.md C.1)
  setup: (name, password, company) => request('POST', '/api/setup', company ? { name, password, company } : { name, password }),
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

  // Phase 1 (CONTRACTS.md P1.8)
  answerOffer: (id, answer, tweak) =>
    request('POST', `/api/offers/${encodeURIComponent(id)}/answer`, tweak ? { answer, tweak } : { answer }),
  bossStart: () => request('POST', '/api/boss/start'),
  bossEnd: () => request('POST', '/api/boss/end'),
  score: () => request('GET', '/api/score'),
  devClock: (hours) => request('POST', '/api/dev/clock', { hours }),
  loadMap: () => request('GET', '/api/loadmap'),
  addLoadItem: (title, detail) => request('POST', '/api/loadmap/items', detail ? { title, detail } : { title }),
  patchLoadItem: (id, fields) => request('PATCH', `/api/loadmap/items/${encodeURIComponent(id)}`, fields),
  handOffLoadItem: (id) => request('POST', `/api/loadmap/items/${encodeURIComponent(id)}/hand-off`),
  agents: () => request('GET', '/api/agents'),
  keyring: () => request('GET', '/api/keyring'),
  revokeGrant: (id) => request('POST', `/api/keyring/${encodeURIComponent(id)}/revoke`),

  // Company setup (CONTRACTS.md C.1, M.2): any of { name, description, red_lines, web_search, workspace_dir }
  patchCompany: (fields) => request('PATCH', '/api/company', fields),

  // Companies (CONTRACTS.md M.2)
  companies: () => request('GET', '/api/companies'),
  // company = the setup `company` object of C.1
  createCompany: (company) => request('POST', '/api/companies', company),
  switchCompany: (id) => request('POST', `/api/companies/${encodeURIComponent(id)}/switch`),
  archiveCompany: (id) => request('POST', `/api/companies/${encodeURIComponent(id)}/archive`),
  restoreCompany: (id) => request('POST', `/api/companies/${encodeURIComponent(id)}/restore`),

  // Claude connection (CONTRACTS.md K.1 to K.3)
  claudeCheck: (depth) => request('POST', '/api/claude/check', { depth }),
  claudeConnect: () => request('POST', '/api/claude/connect'),
  claudeTestMode: (on) => request('POST', '/api/claude/test-mode', { on }),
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
