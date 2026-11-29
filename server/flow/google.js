// The Google connection (Phase 1.7): one per company, held by Nightshift only. No agent, queue,
// ticker or background job uses it; only the owner's button presses reach Google (routes/google.js).
//
// OAuth 2.0 authorization code flow with PKCE (S256). The browser leaves for Google's sign-in with a
// random single-use state; the server keeps only its sha256, bound to the company and member that
// started it, with the PKCE verifier encrypted, for 10 minutes. The session cookie is SameSite=Strict,
// so the browser does not send it on the redirect back from Google: the callback finds the flow by
// the state record alone, finishes the exchange, then sends the browser to "/" where the normal
// session takes over.
//
// The refresh token is stored only encrypted (crypto.js, KEYRING_KEY) and wiped on disconnect or
// when Google refuses it. Access tokens live in this process's memory only. No token, code or the
// client secret is ever put in an event, a log line, an error message or a response.
//
// The account email comes from the OpenID userinfo endpoint over TLS, with the fresh access token
// (not from the id_token, so there is no token signature or claim to check here).
import crypto from 'node:crypto';
import { query, tx } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { now as clockNow } from '../clock.js';
import { HttpError, conflict } from '../routes/http.js';
import { encryptSecret, decryptSecret, KeyringError } from './crypto.js';
import { getCompanyById, isHighSignal } from './company.js';

export const PROVIDER = 'google';
export const SETUP_DOC = 'docs/google-setup.md';
export const GMAIL_COMPOSE = 'https://www.googleapis.com/auth/gmail.compose';
export const DRIVE_FILE = 'https://www.googleapis.com/auth/drive.file';
export const GOOGLE_SCOPES = Object.freeze(['openid', 'email', GMAIL_COMPOSE, DRIVE_FILE]);
const NEEDED_SCOPES = [GMAIL_COMPOSE, DRIVE_FILE];

const STATE_TTL_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 20_000;
// Refresh a little before Google's expiry, so a call never starts with a token about to die.
const EXPIRY_MARGIN_MS = 60_000;

// ---- configuration -----------------------------------------------------------------------------

const DEFAULT_ENDPOINTS = Object.freeze({
  auth: 'https://accounts.google.com/o/oauth2/v2/auth',
  token: 'https://oauth2.googleapis.com/token',
  revoke: 'https://oauth2.googleapis.com/revoke',
  userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
  gmail: 'https://gmail.googleapis.com/gmail/v1',
  drive: 'https://www.googleapis.com/drive/v3',
  upload: 'https://www.googleapis.com/upload/drive/v3',
  redirect: null, // null = http://127.0.0.1:<PORT or 4747>/api/connections/google/callback
});

let endpointOverride = null;
/** Tests point every Google address at a local fake server. Pass null to go back to Google. */
export function _setGoogleEndpoints(map) { endpointOverride = map || null; }
export const endpoints = () => ({ ...DEFAULT_ENDPOINTS, ...(endpointOverride || {}) });

/** The OAuth client from .env, read on every call. Both values are needed; neither leaves the server. */
export function googleConfig() {
  const clientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
  return { clientId, clientSecret, configured: Boolean(clientId && clientSecret) };
}

export const googleConfigured = () => googleConfig().configured;

/** Google is offered only when set up on this computer, and never for the High Signal sample. */
export function googleAvailable(company) {
  return googleConfigured() && Boolean(company) && !isHighSignal(company);
}

export function redirectUri() {
  const own = endpoints().redirect;
  if (own) return own;
  const port = Number(process.env.PORT) || 4747;
  return `http://127.0.0.1:${port}/api/connections/google/callback`;
}

export const NOT_CONFIGURED_MESSAGE =
  `Google is not set up on this computer yet. It needs a one-time setup: follow ${SETUP_DOC} in the Nightshift folder, then restart Nightshift.`;
export const HIGHSIGNAL_MESSAGE =
  'The High Signal sample never connects to Google: applicant pages do not go to your Google account.';

function requireConfigured() {
  const cfg = googleConfig();
  if (!cfg.configured) throw new HttpError(409, 'not_configured', NOT_CONFIGURED_MESSAGE);
  return cfg;
}

const needsReconnectError = () => new HttpError(409, 'needs_reconnect',
  'Google asks you to sign in again. Press Reconnect Google.');
const unreachable = () => new HttpError(502, 'google_unavailable',
  'Could not reach Google. Check the internet connection and try again.');

// ---- talking to Google -------------------------------------------------------------------------

/**
 * One request to Google. -> { ok, status, body } with the JSON body when there is one.
 * A network failure or timeout becomes a plain 502. Nothing about the request is logged.
 */
export async function googleFetch(url, { method = 'GET', headers = {}, body } = {}) {
  let res;
  try {
    res = await fetch(url, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch {
    throw unreachable();
  }
  let text = '';
  try { text = await res.text(); } catch { text = ''; }
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { ok: res.ok, status: res.status, body: json };
}

const form = (fields) => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields).toString(),
});

/** Asks Google to cancel a token. Best effort: never throws, never logs the token. -> true when Google said yes. */
export async function revokeAtGoogle(token) {
  if (!token) return false;
  try {
    const r = await googleFetch(endpoints().revoke, form({ token }));
    return r.ok;
  } catch {
    return false;
  }
}

// Access tokens: in this process's memory only, by connection id. A restart simply refreshes.
const accessTokens = new Map();
export function _clearTokenCache() { accessTokens.clear(); }

// ---- the connection row ------------------------------------------------------------------------

const lockGoogle = (client, companyId) =>
  client.query('select pg_advisory_xact_lock(hashtext($1))', ['google:' + companyId]);

/** The live connection (connected or waiting for a reconnect), or null. Includes the ciphertext: server only. */
export async function activeConnection(companyId, client) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `select * from connection where company_id = $1 and provider = $2 and status <> 'disconnected'
      order by connected_at desc limit 1`, [companyId, PROVIDER]);
  return rows[0] || null;
}

async function moduleStatus(companyId) {
  const { rows } = await query(
    `select status from module_state where company_id = $1 and module = 'google'`, [companyId]);
  return rows[0]?.status || 'locked';
}

/**
 * What the owner may see about the connection. Never a token. Null when Google is not offered
 * (not set up on this computer, or the High Signal sample), so nothing Google shows.
 * -> { unlocked, status: 'none'|'connected'|'needs_reconnect'|'disconnected', connected, account_email }
 */
export async function googleState(company) {
  if (!googleAvailable(company)) return null;
  const [mod, { rows: [last] }] = await Promise.all([
    moduleStatus(company.id),
    query(
      `select status, account_email from connection where company_id = $1 and provider = $2
        order by (status <> 'disconnected') desc, connected_at desc limit 1`, [company.id, PROVIDER]),
  ]);
  const status = last?.status || 'none';
  return {
    unlocked: mod === 'unlocked',
    status,
    connected: status === 'connected',
    account_email: status === 'connected' || status === 'needs_reconnect' ? last.account_email : null,
  };
}

/** GET /api/connections/google. 409 not_configured without the setup, 403 for High Signal. */
export async function googleStatusFor(companyId) {
  requireConfigured();
  const company = await getCompanyById(companyId);
  if (isHighSignal(company)) throw new HttpError(403, 'highsignal', HIGHSIGNAL_MESSAGE);
  return googleState(company);
}

async function markNeedsReconnect(conn, reason) {
  accessTokens.delete(conn.id);
  await tx(async (client) => {
    await lockGoogle(client, conn.company_id);
    const { rows } = await client.query(
      `update connection set status = 'needs_reconnect', refresh_token = '', updated_at = $2
        where id = $1 and status = 'connected' returning id`, [conn.id, clockNow()]);
    if (!rows.length) return;
    await logEvent({
      company_id: conn.company_id, actor_type: 'system', kind: 'connection.needs_reconnect',
      subject_type: 'connection', subject_id: conn.id,
      details: { provider: PROVIDER, account_email: conn.account_email, reason },
    }, client);
  });
}

/**
 * A working access token for this connection: from memory, else refreshed with the stored
 * refresh token. Google refusing the refresh (revoked, or expired after about 7 days while the
 * OAuth app is in testing mode) marks the connection needs_reconnect and wipes the dead token.
 */
export async function accessToken(conn, { force = false } = {}) {
  const cached = accessTokens.get(conn.id);
  if (!force && cached && cached.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return cached.token;
  if (conn.status !== 'connected' || !conn.refresh_token) throw needsReconnectError();
  const cfg = requireConfigured();
  let refresh;
  try {
    refresh = decryptSecret(conn.refresh_token);
  } catch {
    await markNeedsReconnect(conn, 'unreadable');
    throw needsReconnectError();
  }
  const r = await googleFetch(endpoints().token, form({
    client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: refresh, grant_type: 'refresh_token',
  }));
  if (r.ok && typeof r.body?.access_token === 'string' && r.body.access_token) {
    const secs = Number(r.body.expires_in);
    accessTokens.set(conn.id, { token: r.body.access_token, expiresAt: Date.now() + (secs > 0 ? secs : 3600) * 1000 });
    return r.body.access_token;
  }
  // Only invalid_grant means the sign-in itself is gone (revoked, expired, password changed), so
  // only then is the stored token wiped. Any other refusal (a bad request, a changed client
  // secret) keeps the connection: fixing the setup must not cost the owner a reconnect.
  if (r.status === 400 && r.body?.error === 'invalid_grant') {
    console.error('[google] refresh refused (invalid_grant); the owner needs to reconnect');
    await markNeedsReconnect(conn, 'refresh_refused');
    throw needsReconnectError();
  }
  if (r.status === 400 || r.status === 401) {
    console.error(`[google] refresh refused (${r.status}); the connection is kept`);
    throw unreachable();
  }
  console.error(`[google] refresh failed (${r.status})`);
  throw unreachable();
}

/**
 * The live connection for an owner's button press, or a plain 409. -> the row.
 */
export async function requireConnection(companyId) {
  requireConfigured();
  const conn = await activeConnection(companyId);
  if (!conn) throw conflict('not_connected', 'Google is not connected for this company. Connect it in Manage companies.');
  if (conn.status === 'needs_reconnect') throw needsReconnectError();
  return conn;
}

/**
 * Calls Google with the connection's access token: request(token) -> { url, method, headers, body }.
 * A 401 refreshes once and tries again. -> { ok, status, body }
 */
export async function callGoogle(conn, request) {
  let token = await accessToken(conn);
  const send = async (t) => {
    const r = request(t);
    return googleFetch(r.url, { method: r.method, headers: { ...(r.headers || {}), Authorization: `Bearer ${t}` }, body: r.body });
  };
  let res = await send(token);
  if (res.status === 401) {
    accessTokens.delete(conn.id);
    token = await accessToken(conn, { force: true });
    res = await send(token);
  }
  return res;
}

/** A plain error for a Google answer that is not ok. Google's own text is never passed on. */
export function googleRefused(res, what) {
  if (res.status === 401) return needsReconnectError();
  if (res.status === 403) {
    return new HttpError(502, 'google_refused',
      `Google refused to ${what}. Check that the Gmail API and the Google Drive API are on in your Google Cloud project (${SETUP_DOC}).`);
  }
  if (res.status === 429) return new HttpError(502, 'google_busy', `Google is busy and did not ${what}. Try again in a minute.`);
  return new HttpError(502, 'google_failed', `Google did not ${what}. Try again in a moment.`);
}

// ---- connect -----------------------------------------------------------------------------------

const hashState = (state) => crypto.createHash('sha256').update(state).digest('hex');

/**
 * The owner presses Connect (or accepts the offer). Needs the session and CSRF checks (the route).
 * -> { url } of Google's sign-in, with a fresh state and PKCE challenge.
 */
export async function startConnect({ companyId, memberId }) {
  const cfg = requireConfigured();
  const company = await getCompanyById(companyId);
  if (!company) throw new HttpError(404, 'not_found', 'Not found.');
  if (isHighSignal(company)) throw new HttpError(403, 'highsignal', HIGHSIGNAL_MESSAGE);
  if ((await moduleStatus(companyId)) !== 'unlocked') {
    throw new HttpError(403, 'locked', 'Gmail and Drive is not open yet. Ask Chief for it, or wait for the offer.');
  }
  const state = crypto.randomBytes(32).toString('base64url');
  const verifier = crypto.randomBytes(48).toString('base64url'); // 64 characters, inside PKCE's 43 to 128
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  let sealed;
  try {
    sealed = encryptSecret(verifier);
  } catch (err) {
    // No usable KEYRING_KEY: nothing can be stored safely, so nothing starts. The message is plain.
    throw new HttpError(503, 'keyring_unavailable', err instanceof KeyringError ? err.message : 'Nightshift cannot store the sign-in safely right now.');
  }
  const created = new Date();
  await query(
    `insert into oauth_state (company_id, member_id, provider, state_hash, code_verifier, created_at, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [companyId, memberId, PROVIDER, hashState(state), sealed, created, new Date(created.getTime() + STATE_TTL_MS)]);
  const url = new URL(endpoints().auth);
  url.search = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: redirectUri(),
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'false',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString();
  return { url: url.toString() };
}

/** Why a sign-in did not finish, as the client reads it from /?google=<reason>. */
export const CALLBACK_REASONS = Object.freeze(['invalid', 'used', 'expired', 'denied', 'scopes', 'failed', 'not_configured', 'company']);

const STATE_RE = /^[A-Za-z0-9_-]{32,128}$/;

async function logFailure(row, reason) {
  try {
    await logEvent({
      company_id: row.company_id, actor_type: 'member', actor_id: row.member_id,
      kind: 'connection.failed', details: { provider: PROVIDER, reason },
    });
  } catch { /* the log is best effort here; the owner sees the reason on the page */ }
}

/**
 * Google's redirect back (GET, no session cookie: see the top of this file). Does nothing without
 * a valid, unexpired, unused state. -> { ok: true, companyId } or { ok: false, reason }.
 * Never throws for anything Google or the browser sent.
 */
export async function finishConnect({ state, code, error }) {
  if (typeof state !== 'string' || !STATE_RE.test(state)) return { ok: false, reason: 'invalid' };
  // Claim the state first, in its own transaction: whatever happens next, it is spent.
  const claimed = await tx(async (client) => {
    const { rows: [s] } = await client.query(
      'select * from oauth_state where state_hash = $1 and provider = $2 for update', [hashState(state), PROVIDER]);
    if (!s) return null;
    if (s.used_at) return { used: true };
    await client.query('update oauth_state set used_at = $2 where id = $1', [s.id, new Date()]);
    return s;
  });
  if (!claimed) return { ok: false, reason: 'invalid' };
  if (claimed.used) return { ok: false, reason: 'used' };
  const fail = async (reason) => {
    await logFailure(claimed, reason);
    return { ok: false, reason };
  };
  if (new Date(claimed.expires_at).getTime() <= Date.now()) return fail('expired');
  if (typeof error === 'string' && error) return fail(error === 'access_denied' ? 'denied' : 'failed');
  if (typeof code !== 'string' || !code || code.length > 4096) return fail('failed');
  const cfg = googleConfig();
  if (!cfg.configured) return fail('not_configured');

  // The company and member that started it must still be there, active, and the owner.
  const company = await getCompanyById(claimed.company_id);
  const { rows: [owner] } = await query(
    `select 1 from member where id = $1 and company_id = $2 and role = 'owner'`, [claimed.member_id, claimed.company_id]);
  if (!company || company.archived_at || isHighSignal(company) || !owner) return fail('company');

  let verifier;
  try {
    verifier = decryptSecret(claimed.code_verifier);
  } catch {
    return fail('failed');
  }

  let tok;
  try {
    tok = await googleFetch(endpoints().token, form({
      code, client_id: cfg.clientId, client_secret: cfg.clientSecret, redirect_uri: redirectUri(),
      grant_type: 'authorization_code', code_verifier: verifier,
    }));
  } catch {
    return fail('failed');
  }
  const access = typeof tok.body?.access_token === 'string' ? tok.body.access_token : '';
  const refresh = typeof tok.body?.refresh_token === 'string' ? tok.body.refresh_token : '';
  if (!tok.ok || !access) {
    console.error(`[google] code exchange refused (${tok.status})`);
    return fail('failed');
  }
  const granted = String(tok.body.scope || '').split(/\s+/).filter(Boolean);
  if (!NEEDED_SCOPES.every((s) => granted.includes(s))) {
    // Google lets the owner untick a box on the consent screen. Without both there is nothing to do.
    await revokeAtGoogle(refresh || access);
    return fail('scopes');
  }
  if (!refresh) {
    await revokeAtGoogle(access);
    return fail('failed');
  }

  let email = '';
  try {
    const who = await googleFetch(endpoints().userinfo, { headers: { Authorization: `Bearer ${access}` } });
    if (who.ok && typeof who.body?.email === 'string' && who.body.email_verified !== false) email = who.body.email.trim();
  } catch {
    email = '';
  }
  if (!email || email.length > 254 || /[\s<>"]/.test(email)) {
    await revokeAtGoogle(refresh);
    return fail('failed');
  }

  const at = clockNow();
  const out = await tx(async (client) => {
    await lockGoogle(client, company.id);
    const { rows: [prev] } = await client.query(
      `select * from connection where company_id = $1 and provider = $2 and status <> 'disconnected' for update`,
      [company.id, PROVIDER]);
    if (prev) {
      await client.query(
        `update connection set status = 'disconnected', refresh_token = '', disconnected_at = $2, updated_at = $2 where id = $1`,
        [prev.id, at]);
    }
    // The Drive folder made under this account before is used again, so a reconnect makes no second folder.
    const { rows: [folder] } = await client.query(
      `select drive_folder_id from connection
        where company_id = $1 and provider = $2 and lower(account_email) = lower($3) and drive_folder_id is not null
        order by connected_at desc limit 1`, [company.id, PROVIDER, email]);
    const { rows: [row] } = await client.query(
      `insert into connection (company_id, provider, account_email, scopes, refresh_token, status, drive_folder_id,
                               connected_at, connected_by, updated_at)
       values ($1, $2, $3, $4, $5, 'connected', $6, $7, $8, $7) returning id`,
      [company.id, PROVIDER, email, granted.join(' '), encryptSecret(refresh), folder?.drive_folder_id || null, at, claimed.member_id]);
    await logEvent({
      company_id: company.id, actor_type: 'member', actor_id: claimed.member_id,
      kind: 'connection.connected', subject_type: 'connection', subject_id: row.id,
      details: {
        provider: PROVIDER, account_email: email, reconnected: Boolean(prev),
        // A different account replacing the old one is said plainly in the log.
        ...(prev && prev.account_email && prev.account_email.toLowerCase() !== email.toLowerCase()
          ? { replaced_email: prev.account_email } : {}),
      },
    }, client);
    return { id: row.id, prev };
  });
  const secs = Number(tok.body.expires_in);
  accessTokens.set(out.id, { token: access, expiresAt: Date.now() + (secs > 0 ? secs : 3600) * 1000 });
  if (out.prev) {
    accessTokens.delete(out.prev.id);
    // Another account replaced: cancel the old one's access too. The same account is left alone,
    // because Google may cancel the whole grant for the app, the new token with it.
    if (out.prev.refresh_token && out.prev.account_email.toLowerCase() !== email.toLowerCase()) {
      try { await revokeAtGoogle(decryptSecret(out.prev.refresh_token)); } catch { /* best effort */ }
    }
  }
  return { ok: true, companyId: company.id };
}

// ---- disconnect --------------------------------------------------------------------------------

/**
 * The owner presses Disconnect: Google is asked to cancel the access (best effort), the stored
 * token is wiped, and the connection is marked disconnected. -> googleState
 */
export async function disconnect({ companyId, memberId }) {
  requireConfigured();
  const conn = await activeConnection(companyId);
  if (!conn) throw conflict('not_connected', 'Google is not connected for this company.');
  let revoked = false;
  if (conn.refresh_token) {
    let token = null;
    try { token = decryptSecret(conn.refresh_token); } catch { token = null; }
    revoked = await revokeAtGoogle(token);
  }
  await tx(async (client) => {
    await lockGoogle(client, companyId);
    const { rows } = await client.query(
      `update connection set status = 'disconnected', refresh_token = '', disconnected_at = $2, updated_at = $2
        where id = $1 and status <> 'disconnected' returning id`, [conn.id, clockNow()]);
    if (!rows.length) throw conflict('not_connected', 'Google is not connected for this company.');
    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'connection.disconnected', subject_type: 'connection', subject_id: conn.id,
      details: { provider: PROVIDER, account_email: conn.account_email, revoked },
    }, client);
  });
  accessTokens.delete(conn.id);
  return googleState(await getCompanyById(companyId));
}

/** Remembers the Drive folder this connection made. */
export async function rememberFolder(connId, folderId) {
  await query('update connection set drive_folder_id = $2, updated_at = $3 where id = $1', [connId, folderId, clockNow()]);
}
