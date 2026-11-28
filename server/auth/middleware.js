// Request guards: local-only Host, CSRF header, session loading, and the login rate limit.
import { findSession } from './sessions.js';
import { moveOffArchived } from '../flow/companies.js';
import { HttpError } from '../routes/http.js';

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * The server binds 127.0.0.1, but a DNS-rebinding page could still reach it under a foreign
 * Host name. Refusing non-local Host headers closes that door.
 */
export function localHostOnly(req, res, next) {
  const host = String(req.headers.host || '');
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
  if (!LOCAL_HOSTS.has(name.toLowerCase())) {
    return next(new HttpError(403, 'forbidden', 'Nightshift only answers on this machine.'));
  }
  next();
}

/**
 * CSRF guard. A cross-site form cannot set custom headers, and a cross-site fetch that sets one
 * needs a CORS preflight we never answer. So the header alone proves the request came from our page.
 */
export function requireCsrfHeader(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.get('X-Nightshift') !== '1') {
    return next(new HttpError(403, 'forbidden', 'Missing the X-Nightshift header.'));
  }
  next();
}

/**
 * Loads the session (if any) onto req.session. Never rejects on its own. A session whose company
 * was archived (another tab did it) moves to another active company first (M.1), so no request
 * ever works in an archived company.
 */
export async function loadSession(req, res, next) {
  let session = await findSession(req);
  if (session?.archived) session = await moveOffArchived(session);
  req.session = session;
  next();
}

export function requireSession(req, res, next) {
  if (!req.session) return next(new HttpError(401, 'unauthorized', 'Please log in.'));
  next();
}

/**
 * At most `max` login attempts per `windowMs`, per client address. In memory is enough:
 * one owner, one machine, and a restart resetting the counter is acceptable.
 */
export function makeLoginLimiter({ max = 5, windowMs = 60_000 } = {}) {
  const hits = new Map();
  return function loginLimiter(req, res, next) {
    const key = req.socket.remoteAddress || 'local';
    const now = Date.now();
    const recent = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      hits.set(key, recent);
      res.set('Retry-After', String(Math.ceil((windowMs - (now - recent[0])) / 1000)));
      return next(new HttpError(429, 'rate_limited', 'Too many tries. Wait a minute and try again.'));
    }
    recent.push(now);
    hits.set(key, recent);
    next();
  };
}
