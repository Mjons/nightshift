// Sessions: the browser holds a random 32-byte token in the ns_session cookie.
// The database only ever stores its sha256, so a leaked session table cannot be replayed.
import crypto from 'node:crypto';
import { query } from '../db/pool.js';
import { config } from '../config.js';

export const COOKIE = 'ns_session';

const sessionDays = () => Number(config.session_days) || 14;

export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Minimal cookie parser: we only need one cookie and there is no cookie-parser installed. */
export function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const key = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!(key in out)) {
      try { out[key] = decodeURIComponent(value); } catch { out[key] = value; }
    }
  }
  return out;
}

function cookieHeader(value, maxAgeSeconds) {
  // No Secure flag: the server is plain http on 127.0.0.1 only.
  return `${COOKIE}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}`;
}

/**
 * Creates the session row (inside `client` if given) and returns the Set-Cookie value.
 * The session holds the account plus the current company and that company's owner member (M.1).
 * Without account_id the member's own account is used.
 */
export async function createSession({ company_id, member_id, account_id = null }, client) {
  const token = crypto.randomBytes(32).toString('base64url');
  const run = client ? client.query.bind(client) : query;
  await run(
    `insert into session (id, company_id, member_id, account_id, expires_at)
     values ($1, $2, $3, coalesce($5, (select account_id from member where id = $3)), now() + make_interval(days => $4))`,
    [hashToken(token), company_id, member_id, sessionDays(), account_id],
  );
  return cookieHeader(token, sessionDays() * 86400);
}

/** Moves a session to another company (switch, archive). The cookie stays the same. */
export async function moveSession(sessionId, { company_id, member_id }, client) {
  const run = client ? client.query.bind(client) : query;
  await run('update session set company_id = $2, member_id = $3 where id = $1', [sessionId, company_id, member_id]);
}

export function clearCookieHeader() {
  return cookieHeader('', 0);
}

export function tokenFrom(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  // Tokens are 43 base64url chars; anything else cannot be ours, so skip the DB round trip.
  return typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

/** -> { id, company_id, member_id, member_name, account_id, archived } or null. */
export async function findSession(req) {
  const token = tokenFrom(req);
  if (!token) return null;
  const { rows } = await query(
    `select s.id, s.company_id, s.member_id, m.name as member_name,
            coalesce(s.account_id, m.account_id) as account_id,
            (c.archived_at is not null) as archived
       from session s
       join member m on m.id = s.member_id and m.company_id = s.company_id
       join company c on c.id = s.company_id
      where s.id = $1 and s.expires_at > now()`,
    [hashToken(token)],
  );
  return rows[0] || null;
}

export async function deleteSession(sessionId, client) {
  const run = client ? client.query.bind(client) : query;
  await run('delete from session where id = $1', [sessionId]);
}

export async function deleteExpiredSessions() {
  await query('delete from session where expires_at <= now()');
}
