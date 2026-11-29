// Phase 1.7, the Google connection: Gmail drafts and Save to Drive. Runs through the HTTP API with a
// fake runner and a local fake Google server (token exchange, refresh, userinfo, revoke, Gmail
// drafts.create, Drive folder and multipart upload), on its own throwaway database. Nothing here
// talks to the real Google.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

// Everything printed while this file runs, so the end can check no token or secret ever was.
const printed = [];
for (const k of ['log', 'error', 'warn', 'info']) {
  const orig = console[k].bind(console);
  console[k] = (...args) => {
    printed.push(args.map((a) => (typeof a === 'string' ? a : (() => { try { return JSON.stringify(a); } catch { return String(a); } })())).join(' '));
    orig(...args);
  };
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-google-'));
const SAMPLE = path.join(TMP, 'highsignal-sample');
fs.mkdirSync(SAMPLE);
fs.writeFileSync(path.join(SAMPLE, 'entry-rules.md'), '# rules\n');
process.env.SAMPLE_PROJECT_DIR = SAMPLE;
// This file's own key and OAuth client. Set before server/env.js loads .env, which never overrides.
process.env.KEYRING_KEY = crypto.randomBytes(32).toString('hex');
const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const CLIENT_SECRET = `test-secret-${crypto.randomBytes(12).toString('hex')}`;
const setGoogleEnv = (on) => {
  if (on) {
    process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
    process.env.GOOGLE_CLIENT_SECRET = CLIENT_SECRET;
  } else {
    // An empty value counts as unset, and keeps .env from filling it in.
    process.env.GOOGLE_CLIENT_ID = '';
    process.env.GOOGLE_CLIENT_SECRET = '';
  }
};
setGoogleEnv(false);

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestDb } from './helpers/testdb.js';

const DAY = 86_400_000;
const EXPORTS = path.join(TMP, 'exports');
const DEFAULT_WS = path.join(TMP, 'default-workspace');
fs.mkdirSync(DEFAULT_WS);
const SCOPE = 'openid email https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/drive.file';
const GRANTED = 'https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/drive.file openid https://www.googleapis.com/auth/userinfo.email';

let db;
let server;
let base;
let m;
let savedDefault;
const ids = {};

// ---- the fake Google -----------------------------------------------------------------------------

const g = {
  server: null, base: null,
  requests: [],                // { method, path, query, headers, body }
  codes: new Map(),            // code -> { challenge, email, scope }
  refresh: new Map(),          // refresh token -> email
  access: new Set(),           // live access tokens
  issued: [],                  // every token and code handed out, for the leak check
  revoked: [],
  refuseRefresh: false,
  refreshError: null,          // { status, error }: refuse a refresh with this instead
  folders: new Map(),          // id -> { name, trashed }
  docs: [],                    // { id, meta, text }
  drafts: [],                  // { raw }
  next: 1,
};
const tok = (p) => {
  const t = `${p}-${crypto.randomBytes(12).toString('hex')}`;
  g.issued.push(t);
  return t;
};

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function fakeGoogle(req, res) {
  const url = new URL(req.url, 'http://x');
  const body = await readBody(req);
  g.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
  const bearer = String(req.headers.authorization || '').replace(/^Bearer /, '');
  const authed = g.access.has(bearer);

  if (url.pathname === '/token' && req.method === 'POST') {
    const f = Object.fromEntries(new URLSearchParams(body));
    if (f.client_id !== CLIENT_ID || f.client_secret !== CLIENT_SECRET) return json(res, 401, { error: 'invalid_client' });
    if (f.grant_type === 'authorization_code') {
      const c = g.codes.get(f.code);
      g.codes.delete(f.code);
      if (!c) return json(res, 400, { error: 'invalid_grant' });
      const challenge = crypto.createHash('sha256').update(String(f.code_verifier || '')).digest('base64url');
      if (challenge !== c.challenge) return json(res, 400, { error: 'invalid_grant', error_description: 'PKCE' });
      if (f.redirect_uri !== c.redirect_uri) return json(res, 400, { error: 'redirect_uri_mismatch' });
      const access = tok('ya29');
      const refresh = tok('1//rt');
      g.access.add(access);
      g.refresh.set(refresh, c.email);
      return json(res, 200, { access_token: access, expires_in: 3599, refresh_token: refresh, scope: c.scope, token_type: 'Bearer', id_token: tok('idt') });
    }
    if (f.grant_type === 'refresh_token') {
      if (g.refreshError) return json(res, g.refreshError.status, { error: g.refreshError.error });
      if (g.refuseRefresh || !g.refresh.has(f.refresh_token)) return json(res, 400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      const access = tok('ya29');
      g.access.add(access);
      return json(res, 200, { access_token: access, expires_in: 3599, scope: GRANTED, token_type: 'Bearer' });
    }
    return json(res, 400, { error: 'unsupported_grant_type' });
  }
  if (url.pathname === '/revoke' && req.method === 'POST') {
    const t = new URLSearchParams(body).get('token');
    g.revoked.push(t);
    g.refresh.delete(t);
    g.access.delete(t);
    return json(res, 200, {});
  }
  if (url.pathname === '/userinfo') {
    if (!authed) return json(res, 401, { error: 'invalid_token' });
    return json(res, 200, { sub: '123', email: g.email || 'owner@example.com', email_verified: true });
  }
  if (!authed) return json(res, 401, { error: { code: 401, message: 'Invalid Credentials' } });
  if (url.pathname === '/gmail/v1/users/me/drafts' && req.method === 'POST') {
    const raw = JSON.parse(body).message.raw;
    g.drafts.push({ raw });
    return json(res, 200, { id: `r-${g.next++}`, message: { id: 'm1', threadId: 't1', labelIds: ['DRAFT'] } });
  }
  if (url.pathname === '/drive/v3/files' && req.method === 'POST') {
    const meta = JSON.parse(body);
    const id = `folder${g.next++}`;
    g.folders.set(id, { name: meta.name, mimeType: meta.mimeType, trashed: false });
    return json(res, 200, { id });
  }
  const file = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
  if (file && req.method === 'GET') {
    const f = g.folders.get(decodeURIComponent(file[1]));
    if (!f) return json(res, 404, { error: { code: 404, message: 'File not found' } });
    return json(res, 200, { id: file[1], trashed: f.trashed });
  }
  if (url.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
    const boundary = String(req.headers['content-type']).match(/boundary=(.+)$/)[1];
    const parts = body.split(`--${boundary}`).slice(1, -1).map((p) => {
      const at = p.indexOf('\r\n\r\n');
      return { head: p.slice(0, at), body: p.slice(at + 4, -2) };
    });
    const meta = JSON.parse(parts[0].body);
    const id = `doc${g.next++}`;
    g.docs.push({ id, meta, text: parts[1].body, parts, query: Object.fromEntries(url.searchParams) });
    return json(res, 200, { id, webViewLink: `https://docs.google.com/document/d/${id}/edit?usp=drivesdk` });
  }
  return json(res, 404, { error: 'not here' });
}

/** What Google's sign-in page does after the owner says yes: a code bound to the PKCE challenge. */
function consent(authUrl, { email = 'owner@example.com', scope = GRANTED } = {}) {
  const u = new URL(authUrl);
  const code = tok('4/code');
  g.codes.set(code, { challenge: u.searchParams.get('code_challenge'), email, scope, redirect_uri: u.searchParams.get('redirect_uri') });
  g.email = email;
  return { code, state: u.searchParams.get('state') };
}

// ---- fake runner (Chief's chat) -------------------------------------------------------------------

const fake = { jobs: [], chat: null };
const usage = (job) => ({
  model: job.agent.model, tokens_in: 10, tokens_out: 5, tokens_cache_read: 0, tokens_cache_write: 0,
  cost_usd: 0.001, web_searches: 0, num_turns: 1, duration_ms: 5,
});
const ok = (job, structured) => ({
  ok: true, run_id: job.run_id, simulated: true, structured, text: JSON.stringify(structured),
  error: null, usage: usage(job), tool_calls: [], api_key_source: null,
});
async function fakeRunner(job) {
  fake.jobs.push(job);
  if (job.purpose === 'chief_chat') {
    const s = fake.chat || { reply: 'Noted.', unlock_request: null };
    fake.chat = null;
    return ok(job, s);
  }
  return { ok: false, run_id: job.run_id, simulated: true, structured: null, text: '', error: { code: 'sdk', message: 'not in this test' }, usage: usage(job), tool_calls: [], api_key_source: null };
}

// ---- helpers ---------------------------------------------------------------------------------------

const responses = [];
const main = { cookie: null };
async function api(method, p, body, { csrf = true, jar = main } = {}) {
  const headers = {};
  if (csrf) headers['x-nightshift'] = '1';
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (jar.cookie) headers.cookie = jar.cookie;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && jar.cookie !== undefined) jar.cookie = setCookie.split(';')[0];
  const text = await res.text();
  responses.push(text, res.headers.get('location') || '');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: parsed, location: res.headers.get('location') };
}

/** Google's redirect back: a plain GET with no session cookie (SameSite=Strict keeps it home). */
const callback = (params) => api('GET', `/api/connections/google/callback?${new URLSearchParams(params)}`, undefined, { csrf: false, jar: {} });

async function waitFor(fn, what, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const q = (text, params) => m.pool.query(text, params);
const one = async (text, params) => (await q(text, params)).rows[0];
const state = async () => (await api('GET', '/api/state')).body;
const eventsIn = async (cid, kind) => (await q('select * from event where company_id = $1 and kind = $2 order by id', [cid, kind])).rows;
const switchTo = async (cid) => assert.equal((await api('POST', `/api/companies/${cid}/switch`)).status, 200);
const company = (cid) => one('select * from company where id = $1', [cid]);

const general = (title, over = {}) => ({
  title, summary: 'A short note for the parents.', draft: 'Hi all,\nPractice moves to 10:00 on Saturday.\nCoach',
  assumptions: ['You send it yourself.'], questions: ['Is the gym open?'], sources: ['Your answer'], ...over,
});
const page = (id) => ({
  applicant_id: id, headline: `Founder of ${id} Ltd`, summary: 'Facts only.',
  rule_checks: [
    { rule: 'revenue', status: 'shown', evidence: 'Says $2M.', note: '' },
    { rule: 'role', status: 'unclear', evidence: '', note: '' },
    { rule: 'track_record', status: 'not_shown', evidence: '', note: '' },
  ],
  unverified: [], questions: [], web_checks: [], sources: [],
});

/** A delivered draft waiting in Needs You, as the queue leaves it. -> { item, task } */
async function makeDraft(cid, { result, label = 'Item', typeKey } = {}) {
  const key = typeKey || (Array.isArray(result.rule_checks) ? 'applicant_review' : 'general');
  const tt = await one('select * from task_type where company_id = $1 and key = $2', [cid, key]);
  const agent = await one(
    `select * from agent where company_id = $1 and kind = 'worker' and playbook = $2 order by created_at limit 1`,
    [cid, key === 'applicant_review' ? 'applicant-review' : 'general-draft']);
  const brief = await one(
    `insert into brief (company_id, task_type_id, state, worker_agent_id) values ($1, $2, 'confirmed', $3) returning *`,
    [cid, tt.id, agent.id]);
  const task = await one(
    `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label, state, result, result_state, finished_at)
     values ($1, $2, $3, $4, $5, $5, 'needs_you', $6, 'draft', now()) returning *`,
    [cid, brief.id, tt.id, agent.id, label, JSON.stringify(result)]);
  const item = await one(
    `insert into needs_you (company_id, kind, task_id, agent_id, title, body) values ($1, 'draft_review', $2, $3, $4, $5) returning *`,
    [cid, task.id, agent.id, `Draft: ${label}`, JSON.stringify({ type: key })]);
  return { item, task };
}

/** Start, say yes at the fake Google, come back. -> { start, code, state, back } */
async function connect(opts) {
  const start = await api('POST', '/api/connections/google/start');
  assert.equal(start.status, 200, JSON.stringify(start.body));
  const c = consent(start.body.url, opts);
  const back = await callback({ state: c.state, code: c.code, scope: SCOPE });
  return { start, ...c, back };
}

const mkCompany = async (name) => {
  const r = await api('POST', '/api/companies', { name, template: 'blank', workspace_dir: '', web_search: false });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  await q(`update agent set name = 'Nova' where company_id = $1 and kind = 'chief'`, [r.body.company.id]);
  return r.body.company.id;
};
const unlockGoogle = (cid) => q(`update module_state set status = 'unlocked' where company_id = $1 and module = 'google'`, [cid]);

before(async () => {
  db = await createTestDb();
  m = {
    app: await import('../server/app.js'),
    runs: await import('../server/flow/runs.js'),
    pool: await import('../server/db/pool.js'),
    background: await import('../server/flow/background.js'),
    sse: await import('../server/sse.js'),
    clock: await import('../server/clock.js'),
    config: (await import('../server/config.js')).config,
    drafts: await import('../server/flow/drafts.js'),
    text: await import('../server/flow/draft-text.js'),
    engine: await import('../server/guide/engine.js'),
    google: await import('../server/flow/google.js'),
    gdrafts: await import('../server/flow/google-drafts.js'),
    crypto: await import('../server/flow/crypto.js'),
    chat: await import('../server/flow/chat.js'),
    env: await import('../server/env.js'),
  };
  m.runs.setRunner(fakeRunner);
  m.drafts._setExportsRoot(EXPORTS);
  savedDefault = m.config.company_defaults.workspace_dir;
  m.config.company_defaults.workspace_dir = DEFAULT_WS;
  server = http.createServer(m.app.createApp());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  g.server = http.createServer((req, res) => { fakeGoogle(req, res).catch(() => json(res, 500, {})); });
  await new Promise((r) => g.server.listen(0, '127.0.0.1', r));
  g.base = `http://127.0.0.1:${g.server.address().port}`;
  m.google._setGoogleEndpoints({
    auth: `${g.base}/o/oauth2/v2/auth`, token: `${g.base}/token`, revoke: `${g.base}/revoke`, userinfo: `${g.base}/userinfo`,
    gmail: `${g.base}/gmail/v1`, drive: `${g.base}/drive/v3`, upload: `${g.base}/upload/drive/v3`,
    redirect: `${base}/api/connections/google/callback`,
  });
});

after(async () => {
  m.runs.setRunner(null);
  m.drafts._setExportsRoot(null);
  m.google._setGoogleEndpoints(null);
  m.config.company_defaults.workspace_dir = savedDefault;
  m.clock.setOffset(0);
  setGoogleEnv(false);
  await m.background.settled();
  m.sse.closeStreams();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  g.server.closeAllConnections();
  await new Promise((r) => g.server.close(r));
  await m.pool.closePools();
  await new Promise((r) => setTimeout(r, 250));
  await db.drop();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ---- the renderers (pure) --------------------------------------------------------------------------

test('renderer: the email body is only the draft; the Drive HTML has structure and escapes agent text', () => {
  const { renderEmailBody, renderDraftHtml, renderDraftFile } = m.text;
  const r = general('Gym <b>booking</b>', {
    draft: 'Hi all,\r\n<script>alert(1)</script>\u0007\n\n- bring shoes\nCoach', summary: 'Sum & more', questions: ['One\ntwo'],
  });
  assert.equal(renderEmailBody(r), 'Hi all,\n<script>alert(1)</script>\n\n- bring shoes\nCoach\n', 'text stays as typed; control characters dropped');
  assert.equal(renderEmailBody(page('app-1')), '', 'an applicant page has no email body');
  const meta = { company: 'Hoops & Co', agent: 'Drafter', day: '2026-11-29', status: 'waiting' };
  const html = renderDraftHtml(r, {}, meta);
  assert.match(html, /^<!doctype html><html><head><meta charset="utf-8"><title>Gym &lt;b&gt;booking&lt;\/b&gt;<\/title>/);
  assert.match(html, /<h1>Gym &lt;b&gt;booking&lt;\/b&gt;<\/h1>/);
  assert.match(html, /<p>Company: Hoops &amp; Co<br>Drafted by: Drafter<br>Date: 2026-11-29<br>Status: Waiting for your review<\/p>\n<hr>/);
  assert.match(html, /<p>Sum &amp; more<\/p>/);
  assert.match(html, /<h2>Draft<\/h2>\n<p>Hi all,<br>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/p>\n<ul><li>bring shoes<\/li><\/ul>\n<p>Coach<\/p>/);
  assert.match(html, /<h2>Questions for you<\/h2>\n<ul><li>One<br>two<\/li><\/ul>/);
  assert.doesNotMatch(html, /<script|<b>/, 'nothing an agent wrote becomes markup');
  // Same words as the saved file, only marked up.
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  for (const line of renderDraftFile(r, {}, meta).split('\n')) {
    const t = line.replace(/^(#+ |- )/, '').trim();
    if (t && t !== '---') assert.ok(html.includes(esc(t)), `missing: ${t}`);
  }
});

// ---- not set up ------------------------------------------------------------------------------------

test('setup: High Signal and three blank companies; every company has the google row, locked', async () => {
  assert.equal((await api('POST', '/api/setup', { name: 'Michael', password: 'correct horse' })).status, 201);
  assert.equal((await api('POST', '/api/chief/name', { name: 'Nova' })).status, 200);
  ids.hs = (await state()).company.id;
  ids.plain = await mkCompany('Plain Co');
  ids.hoops = await mkCompany('Downtown Hoops');
  ids.asker = await mkCompany('Asker Club');
  for (const cid of [ids.hs, ids.plain, ids.hoops, ids.asker]) {
    assert.equal((await one(`select status from module_state where company_id = $1 and module = 'google'`, [cid])).status, 'locked');
  }
  const { FRESH_MODULES } = await import('../server/flow/companies.js');
  assert.ok(FRESH_MODULES.some(([mod, st]) => mod === 'google' && st === 'locked'));
});

test('without GOOGLE_CLIENT_ID nothing Google shows: State null, routes 409 with the setup doc, never offered', async () => {
  setGoogleEnv(false);
  await switchTo(ids.plain);
  const s = await state();
  assert.equal(s.google, null);
  for (const [method, p] of [['GET', '/api/connections/google'], ['POST', '/api/connections/google/start'], ['POST', '/api/connections/google/disconnect']]) {
    const r = await api(method, p);
    assert.equal(r.status, 409, p);
    assert.equal(r.body.error, 'not_configured');
    assert.match(r.body.message, /docs\/google-setup\.md/);
    assert.match(r.body.message, /one-time setup/);
  }
  // Even unlocked by hand, start stays refused without the setup.
  // Three copies would earn it, but it is never offered here, and never the next locked piece.
  m.clock.setOffset(DAY);
  const d = await makeDraft(ids.plain, { result: general('Note A') });
  for (let i = 0; i < 3; i++) assert.equal((await api('POST', `/api/inbox/${d.item.id}/copied`)).status, 200);
  assert.equal((await eventsIn(ids.plain, 'draft.copied')).length, 3);
  assert.equal(await m.engine.evaluate(await company(ids.plain)), null);
  await q(`update module_state set status = 'unlocked' where company_id = $1 and module <> 'google'`, [ids.plain]);
  assert.equal((await state()).next_locked, null, 'Gmail and Drive is never shown as the next piece without the setup');
  // Chief's guide is told it needs the setup, and the framework hint is left out.
  fake.chat = { reply: 'Sure, opening it.', unlock_request: 'google' };
  assert.equal((await api('POST', '/api/chief/message', { text: 'Can you put this in my Gmail?' })).status, 202);
  await m.background.settled();
  const last = (await q(`select body from message where company_id = $1 and author_type = 'agent' order by created_at desc limit 1`, [ids.plain])).rows[0];
  assert.match(last.body, /It needs a one-time setup: follow docs\/google-setup\.md in the Nightshift folder, then restart Nightshift\./);
  assert.equal((await one(`select status from module_state where company_id = $1 and module = 'google'`, [ids.plain])).status, 'locked');
  assert.equal((await eventsIn(ids.plain, 'module.requested')).length, 0);
  const job = fake.jobs.filter((j) => j.purpose === 'chief_chat').at(-1);
  assert.deepEqual(job.input.google, { set_up: false, highsignal: false, unlocked: false, status: 'none' });
  assert.ok(!job.input.framework.unlocks.some((u) => u.title === 'Gmail and Drive'));
  const { buildPrompts } = await import('../server/agents/prompts.js');
  const p = buildPrompts(job);
  assert.match(p.systemPrompt, /It is not set up on this computer yet\. If the owner asks for it, say it needs a one-time setup first, described in docs\/google-setup\.md/);
  assert.match(p.systemPrompt, /Nightshift never sends it: the owner opens Gmail, reads it and presses Send there\./);
  assert.match(p.systemPrompt, /Only the owner's own button press reaches Google\. No agent can, and agents have no Google tool\./);
  assert.doesNotMatch(p.systemPrompt, /applicant|High Signal/i, 'a blank company never hears of applicants');
  assert.match(p.systemPrompt, /about 7 days/);
  assert.doesNotMatch(p.systemPrompt, /—/);
  m.clock.setOffset(0);
});

// ---- set up ----------------------------------------------------------------------------------------

test('with the setup: High Signal never gets Google; a blank company needs the piece unlocked first', async () => {
  setGoogleEnv(true);
  await switchTo(ids.hs);
  assert.equal((await state()).google, null);
  for (const [method, p] of [['GET', '/api/connections/google'], ['POST', '/api/connections/google/start']]) {
    const r = await api(method, p);
    assert.equal(r.status, 403, p);
    assert.equal(r.body.error, 'highsignal');
  }
  await unlockGoogle(ids.hs);
  assert.equal((await api('POST', '/api/connections/google/start')).status, 403, 'unlocked by hand, still never');
  assert.equal(await m.engine.unlockOnRequest(m.pool, { company: await company(ids.hs), module: 'google', memberId: null }).catch(() => false), false);

  await switchTo(ids.hoops);
  const s = await state();
  assert.deepEqual(s.google, { unlocked: false, status: 'none', connected: false, account_email: null });
  const r = await api('POST', '/api/connections/google/start');
  assert.equal(r.status, 403);
  assert.equal(r.body.error, 'locked');
  await q(`update module_state set status = 'unlocked' where company_id = $1 and module <> 'google'`, [ids.hoops]);
  assert.deepEqual((await state()).next_locked, { module: 'google', title: 'Gmail and Drive', hint: 'Unlocks after you copy or save three drafts.' });
  await q(`update module_state set status = 'locked' where company_id = $1 and module <> 'google' and module not in ('map', 'briefs', 'needs_you')`, [ids.hoops]);
});

test('the Google piece is offered at three copies or saves, not before, one offer a day', async () => {
  await switchTo(ids.hoops);
  const co = await company(ids.hoops);
  const d1 = await makeDraft(ids.hoops, { result: general('Email to parents'), label: 'Email the parents' });
  const d2 = await makeDraft(ids.hoops, { result: general('Gym booking') });
  ids.hoopsItem = d1.item.id;
  m.clock.setOffset(DAY); // day 2: offers may start
  assert.equal((await api('POST', `/api/inbox/${d1.item.id}/copied`)).status, 200);
  assert.equal(await m.engine.evaluate(co), null, 'one copy: not yet');
  assert.equal((await api('POST', `/api/inbox/${d1.item.id}/copied`)).status, 200);
  assert.equal(await m.engine.evaluate(co), null, 'two copies: not yet');
  // Copy events carry the draft and the owner.
  const copied = await eventsIn(ids.hoops, 'draft.copied');
  assert.equal(copied.length, 2);
  assert.equal(copied[0].actor_type, 'member');
  assert.equal(copied[0].details.needs_you_id, d1.item.id);
  assert.equal(copied[0].subject_id, d1.task.id);
  // A save to folder counts too.
  assert.equal((await api('POST', `/api/inbox/${d2.item.id}/export`)).status, 200);

  const offer = await m.engine.evaluate(co);
  assert.ok(offer, 'three copies or saves earn it');
  assert.equal(offer.module, 'google');
  assert.equal(offer.subject_key, 'google');
  assert.equal(offer.say, "You've copied or saved 3 drafts. Want them to go straight into your Gmail drafts or Drive?");
  const s = await state();
  assert.equal(s.modules.google, 'offered');
  assert.equal(s.offer.cta, 'Connect Google');
  assert.equal(await m.engine.evaluate(co), null, 'one offer at a time, one a day');

  const r = await api('POST', `/api/offers/${offer.id}/answer`, { answer: 'accepted' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await state()).google.unlocked, true);
  assert.equal(await m.engine.evaluate(co), null, 'nothing else today');
  // Accepting does not connect anything: that needs the owner at Google.
  assert.equal((await q('select count(*)::int as n from connection where company_id = $1', [ids.hoops])).rows[0].n, 0);
});

test('asking Chief "connect my Google Drive" opens it at once', async () => {
  await switchTo(ids.asker);
  await makeDraft(ids.asker, { result: general('Asker note') }); // a brief with a result: free chat
  fake.chat = { reply: 'Opening Gmail and Drive.', unlock_request: 'google' };
  assert.equal((await api('POST', '/api/chief/message', { text: 'connect my Google Drive' })).status, 202);
  await waitFor(async () => (await state()).google?.unlocked, 'google unlocked');
  await m.background.settled();
  assert.deepEqual((await eventsIn(ids.asker, 'module.requested')).at(-1).details, { module: 'google', via: 'chat' });
  const job = fake.jobs.filter((j) => j.purpose === 'chief_chat').at(-1);
  assert.deepEqual(job.input.google, { set_up: true, highsignal: false, unlocked: false, status: 'none' });
  assert.ok(job.input.framework.unlocks.some((u) => u.title === 'Gmail and Drive'));
  const { buildPrompts } = await import('../server/agents/prompts.js');
  const p = buildPrompts(job);
  assert.match(p.systemPrompt, /google: Gmail and Drive/);
  assert.match(p.systemPrompt, /is asking for google: set it to "google"/);
  assert.match(p.systemPrompt, /It is not open yet for this company\./);

  const { simulatedUnlock } = await import('../server/agents/simulate.js');
  for (const t of ['Can you put this in my Gmail?', 'connect my Google Drive', 'Save it to drive please']) assert.equal(simulatedUnlock(t), 'google', t);
  for (const t of ['Where are my drafts?', 'Approve the draft']) assert.notEqual(simulatedUnlock(t), 'google', t);
  const { UNLOCK_MODULES, validate } = await import('../server/agents/schemas.js');
  assert.ok(UNLOCK_MODULES.includes('google'));
  assert.equal(validate('ChatReply', { reply: 'ok', unlock_request: 'google' }).value.unlock_request, 'google');
  const { validateChatReply, UNLOCKABLE } = await import('../server/flow/shapes.js');
  assert.ok(UNLOCKABLE.includes('google'));
  assert.equal(validateChatReply({ reply: 'ok', unlock_request: 'google' }).value.unlock_request, 'google');
  assert.ok(m.chat.UNLOCKABLE.includes('google'));

  // High Signal: asked for, never opened, and Chief's reply says why in fixed words.
  await switchTo(ids.hs);
  await q(`update module_state set status = 'locked' where company_id = $1 and module = 'google'`, [ids.hs]);
  await makeDraft(ids.hs, { result: page('app-9') });
  fake.chat = { reply: 'Sure.', unlock_request: 'google' };
  assert.equal((await api('POST', '/api/chief/message', { text: 'Put this in my Gmail please' })).status, 202);
  await m.background.settled();
  const last = (await q(`select body from message where company_id = $1 and author_type = 'agent' order by created_at desc limit 1`, [ids.hs])).rows[0];
  assert.match(last.body, /never connects to Google/);
  assert.equal((await one(`select status from module_state where company_id = $1 and module = 'google'`, [ids.hs])).status, 'locked');
  const hsJob = fake.jobs.filter((j) => j.purpose === 'chief_chat').at(-1);
  assert.equal(hsJob.input.google.highsignal, true);
  assert.ok(!hsJob.input.framework.unlocks.some((u) => u.title === 'Gmail and Drive'));
  assert.match(buildPrompts(hsJob).systemPrompt, /This company is the High Signal sample, so it never connects to Google: applicant pages never go to Google\./);
});

// ---- connecting ------------------------------------------------------------------------------------

test('connect: Google sign-in with PKCE and a single-use state, back without the session cookie', async () => {
  await switchTo(ids.hoops);
  const start = await api('POST', '/api/connections/google/start');
  assert.equal(start.status, 200);
  const u = new URL(start.body.url);
  assert.equal(`${u.origin}${u.pathname}`, `${g.base}/o/oauth2/v2/auth`);
  const p = Object.fromEntries(u.searchParams);
  assert.equal(p.client_id, CLIENT_ID);
  assert.equal(p.redirect_uri, `${base}/api/connections/google/callback`);
  assert.equal(p.response_type, 'code');
  assert.equal(p.scope, SCOPE);
  assert.equal(p.access_type, 'offline');
  assert.equal(p.prompt, 'consent');
  assert.equal(p.include_granted_scopes, 'false');
  assert.equal(p.code_challenge_method, 'S256');
  assert.match(p.code_challenge, /^[A-Za-z0-9_-]{43}$/);
  assert.match(p.state, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!('client_secret' in p));
  // The server keeps only the state's hash, and the verifier encrypted.
  const row = await one('select * from oauth_state where company_id = $1 order by created_at desc limit 1', [ids.hoops]);
  assert.equal(row.state_hash, crypto.createHash('sha256').update(p.state).digest('hex'));
  assert.match(row.code_verifier, /^v1:/);
  const verifier = m.crypto.decryptSecret(row.code_verifier);
  assert.equal(crypto.createHash('sha256').update(verifier).digest('base64url'), p.code_challenge);
  assert.ok(new Date(row.expires_at) - new Date(row.created_at) === 10 * 60_000);

  // Missing the CSRF header or the session: refused.
  assert.equal((await api('POST', '/api/connections/google/start', undefined, { csrf: false })).status, 403);
  assert.equal((await api('POST', '/api/connections/google/start', undefined, { jar: {} })).status, 401);

  const c = consent(start.body.url, { email: 'coach@example.com' });
  const back = await callback({ state: c.state, code: c.code, scope: SCOPE });
  assert.equal(back.status, 303);
  assert.equal(back.location, '/?google=connected');
  // The code exchange sent the PKCE verifier, the secret and the same redirect address.
  const ex = g.requests.filter((r) => r.path === '/token').at(-1);
  const f = Object.fromEntries(new URLSearchParams(ex.body));
  assert.equal(f.grant_type, 'authorization_code');
  assert.equal(f.code_verifier, verifier);
  assert.equal(f.redirect_uri, p.redirect_uri);
  assert.equal(f.client_secret, CLIENT_SECRET);

  const conn = await one(`select * from connection where company_id = $1 and status = 'connected'`, [ids.hoops]);
  assert.equal(conn.account_email, 'coach@example.com');
  assert.equal(conn.provider, 'google');
  assert.match(conn.scopes, /gmail\.compose/);
  // Encrypted at rest: the stored value is not the token and does not contain it.
  const issuedRefresh = [...g.refresh.keys()].at(-1);
  assert.notEqual(conn.refresh_token, issuedRefresh);
  assert.ok(!conn.refresh_token.includes(issuedRefresh));
  assert.match(conn.refresh_token, /^v1:/);
  assert.equal(m.crypto.decryptSecret(conn.refresh_token), issuedRefresh);
  const ev = (await eventsIn(ids.hoops, 'connection.connected')).at(-1);
  assert.equal(ev.actor_type, 'member');
  assert.deepEqual(ev.details, { provider: 'google', account_email: 'coach@example.com', reconnected: false });
  const s = await state();
  assert.deepEqual(s.google, { unlocked: true, status: 'connected', connected: true, account_email: 'coach@example.com' });
  assert.deepEqual((await api('GET', '/api/connections/google')).body, s.google);

  // Single use: the same state again does nothing.
  const again = await callback({ state: c.state, code: c.code });
  assert.equal(again.location, '/?google=used');
  assert.equal((await q('select count(*)::int as n from connection where company_id = $1', [ids.hoops])).rows[0].n, 1);
  // Unknown, malformed or missing states do nothing.
  assert.equal((await callback({ state: crypto.randomBytes(32).toString('base64url'), code: 'x' })).location, '/?google=invalid');
  assert.equal((await callback({ state: '<script>', code: 'x' })).location, '/?google=invalid');
  assert.equal((await callback({ code: 'x' })).location, '/?google=invalid');
});

test('connect: an expired state, a denied sign-in and missing scopes leave nothing connected', async () => {
  await switchTo(ids.asker);
  // Expired: ten minutes passed.
  const s1 = await api('POST', '/api/connections/google/start');
  const c1 = consent(s1.body.url);
  await q(`update oauth_state set expires_at = now() - interval '1 second' where company_id = $1 and used_at is null`, [ids.asker]);
  assert.equal((await callback({ state: c1.state, code: c1.code })).location, '/?google=expired');
  // Denied at Google.
  const s2 = await api('POST', '/api/connections/google/start');
  const st2 = new URL(s2.body.url).searchParams.get('state');
  assert.equal((await callback({ state: st2, error: 'access_denied' })).location, '/?google=denied');
  // A box left unticked: Drive missing. The tokens are cancelled at Google.
  const s3 = await api('POST', '/api/connections/google/start');
  const c3 = consent(s3.body.url, { scope: 'openid https://www.googleapis.com/auth/gmail.compose' });
  const before3 = g.revoked.length;
  assert.equal((await callback({ state: c3.state, code: c3.code })).location, '/?google=scopes');
  assert.equal(g.revoked.length, before3 + 1);
  assert.equal((await q('select count(*)::int as n from connection where company_id = $1', [ids.asker])).rows[0].n, 0);
  const failed = await eventsIn(ids.asker, 'connection.failed');
  assert.deepEqual(failed.map((e) => e.details.reason), ['expired', 'denied', 'scopes']);
  assert.equal((await state()).google.status, 'none');
});

test('connect: a state belongs to the company that started it, and an archived company is not connected', async () => {
  // Started in Asker, the owner switches to Plain before coming back: Asker is connected, not Plain.
  await switchTo(ids.asker);
  const s = await api('POST', '/api/connections/google/start');
  const c = consent(s.body.url, { email: 'asker@example.com' });
  setGoogleEnv(true);
  await switchTo(ids.plain);
  assert.equal((await callback({ state: c.state, code: c.code })).location, '/?google=connected');
  assert.equal((await one(`select account_email from connection where company_id = $1 and status = 'connected'`, [ids.asker])).account_email, 'asker@example.com');
  assert.equal((await q('select count(*)::int as n from connection where company_id = $1', [ids.plain])).rows[0].n, 0);
  assert.equal((await state()).google.status, 'none', 'Plain shows nothing connected');

  // Started in a company that is archived before the owner comes back: nothing connected.
  const temp = await mkCompany('Short Lived');
  await unlockGoogle(temp);
  const st = await api('POST', '/api/connections/google/start');
  const ct = consent(st.body.url);
  await switchTo(ids.hoops);
  assert.equal((await api('POST', `/api/companies/${temp}/archive`)).status, 200);
  assert.equal((await callback({ state: ct.state, code: ct.code })).location, '/?google=company');
  assert.equal((await q('select count(*)::int as n from connection where company_id = $1', [temp])).rows[0].n, 0);
});

// ---- the two buttons -------------------------------------------------------------------------------

test('Put in Gmail drafts: a draft in Gmail, never sent, logged; To is validated and headers cannot be injected', async () => {
  await switchTo(ids.hoops);
  const r = await api('POST', `/api/inbox/${ids.hoopsItem}/gmail-draft`, { to: ' parent@example.com, coach.two+club@school.example.org ,PARENT@example.com' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // The link opens the connected account's drafts, even with several accounts signed in.
  assert.deepEqual(r.body, { ok: true, recipients: 2, gmail_url: 'https://mail.google.com/mail/?authuser=coach%40example.com#drafts' });
  assert.equal(m.gdrafts.gmailDraftsUrl('a+b c@example.com'), 'https://mail.google.com/mail/?authuser=a%2Bb%20c%40example.com#drafts');
  const call = g.requests.filter((x) => x.path === '/gmail/v1/users/me/drafts').at(-1);
  assert.equal(call.method, 'POST');
  assert.match(call.headers.authorization, /^Bearer ya29-/);
  const raw = Buffer.from(g.drafts.at(-1).raw, 'base64url').toString('utf8');
  const [head, body] = raw.split('\r\n\r\n');
  const lines = head.split('\r\n');
  assert.equal(lines[0], 'To: parent@example.com, coach.two+club@school.example.org');
  assert.ok(!/^From:/m.test(head), 'Gmail fills in From');
  assert.ok(!/^Bcc:/mi.test(head));
  const subject = head.match(/^Subject: (.+(?:\r\n .+)*)/m)[1].split('\r\n ').map((w) => Buffer.from(w.match(/^=\?UTF-8\?B\?(.*)\?=$/)[1], 'base64').toString('utf8')).join('');
  assert.equal(subject, 'Email to parents');
  assert.match(head, /Content-Type: text\/plain; charset="UTF-8"/);
  // The body is only the draft itself: no title line, no summary, assumptions, questions or sources.
  const text = Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8');
  assert.equal(text, 'Hi all,\r\nPractice moves to 10:00 on Saturday.\r\nCoach\r\n');
  assert.doesNotMatch(text, /^#|Email to parents|A short note|Assumptions|Questions|Sources|Your answer/m);
  const ev = (await eventsIn(ids.hoops, 'draft.gmail_drafted')).at(-1);
  assert.equal(ev.actor_type, 'member');
  assert.deepEqual(ev.details, { needs_you_id: ids.hoopsItem, recipients: 2 });

  // Empty To is fine: no To header.
  assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/gmail-draft`, { to: '' })).status, 200);
  assert.ok(!/^To:/m.test(Buffer.from(g.drafts.at(-1).raw, 'base64url').toString('utf8').split('\r\n\r\n')[0]));
  assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/gmail-draft`)).status, 200);

  const sent = g.drafts.length;
  for (const bad of [
    'a@example.com\r\nBcc: evil@example.com', 'a@example.com\nBcc: evil@example.com', 'Ann <a@example.com>', '"a"@example.com',
    'a@example', 'not an address', 'a@example.com; b@example.com', 'a@@example.com', `${'x'.repeat(65)}@example.com`,
    Array.from({ length: 11 }, (_, i) => `p${i}@example.com`).join(', '), 42, ['a@example.com'],
  ]) {
    const res = await api('POST', `/api/inbox/${ids.hoopsItem}/gmail-draft`, { to: bad });
    assert.equal(res.status, 400, String(bad));
  }
  assert.equal(g.drafts.length, sent, 'nothing reached Gmail');
  assert.equal(Array.from({ length: 10 }, (_, i) => `p${i}@example.com`).length, m.gdrafts.TO_MAX);

  // Pure checks: header values lose CR and LF; long subjects fold into short encoded words.
  assert.equal(m.gdrafts.headerValue('Hi\r\nBcc: x@y.z'), 'Hi Bcc: x@y.z');
  const msg = m.gdrafts.buildMessage({ to: [], subject: `Résumé\r\nBcc: evil@example.com ${'ü'.repeat(60)}`, text: 'Body' });
  const msgHead = msg.split('\r\n\r\n')[0];
  assert.ok(!/^Bcc:/mi.test(msgHead));
  for (const l of msgHead.split('\r\n')) assert.ok(l.length <= 78, l);
});

test('Save to Drive: one "Nightshift drafts" folder, remembered, and a Google Doc in it', async () => {
  await switchTo(ids.hoops);
  const r = await api('POST', `/api/inbox/${ids.hoopsItem}/drive`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const folders = [...g.folders.entries()];
  assert.equal(folders.length, 1);
  const [folderId, folder] = folders[0];
  assert.deepEqual(folder, { name: 'Nightshift drafts', mimeType: 'application/vnd.google-apps.folder', trashed: false });
  assert.equal((await one(`select drive_folder_id from connection where company_id = $1 and status = 'connected'`, [ids.hoops])).drive_folder_id, folderId);
  const doc = g.docs.at(-1);
  assert.equal(doc.query.uploadType, 'multipart');
  assert.equal(doc.meta.mimeType, 'application/vnd.google-apps.document');
  assert.deepEqual(doc.meta.parents, [folderId]);
  const day = m.clock.dayKey((await company(ids.hoops)).timezone);
  assert.equal(doc.meta.name, `${day} Email to parents`);
  // The full Save to folder text, as simple HTML: headings, paragraphs and lists, no markdown markers.
  assert.match(doc.parts[1].head, /Content-Type: text\/html; charset=UTF-8/);
  assert.match(doc.text, /<h1>Email to parents<\/h1>\n<p>Company: Downtown Hoops<br>Drafted by: Drafter<br>Date: /);
  assert.match(doc.text, /<h2>Draft<\/h2>\n<p>Hi all,<br>Practice moves to 10:00 on Saturday\.<br>Coach<\/p>/);
  assert.match(doc.text, /<h2>Assumptions<\/h2>\n<ul><li>You send it yourself\.<\/li><\/ul>/);
  assert.match(doc.text, /<hr>/);
  assert.doesNotMatch(doc.text, /(^|>)\s*(# |## |- )/m, 'no markdown markers left');
  assert.deepEqual(r.body, { ok: true, file_id: doc.id, web_view_link: `https://docs.google.com/document/d/${doc.id}/edit?usp=drivesdk`, folder: 'Nightshift drafts' });
  const ev = (await eventsIn(ids.hoops, 'draft.drive_saved')).at(-1);
  assert.deepEqual(ev.details, { needs_you_id: ids.hoopsItem, file_id: doc.id });

  // Second save: the same folder, no new one.
  assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/drive`)).status, 200);
  assert.equal(g.folders.size, 1);
  assert.deepEqual(g.docs.at(-1).meta.parents, [folderId]);
  // The folder went to the bin: a new one is made and remembered.
  g.folders.get(folderId).trashed = true;
  assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/drive`)).status, 200);
  assert.equal(g.folders.size, 2);
  const newFolder = [...g.folders.keys()].at(-1);
  assert.deepEqual(g.docs.at(-1).meta.parents, [newFolder]);
  assert.equal((await one(`select drive_folder_id from connection where company_id = $1 and status = 'connected'`, [ids.hoops])).drive_folder_id, newFolder);
});

test('the buttons refuse: not connected, High Signal, applicant pages, other companies, no CSRF, no session', async () => {
  // Not connected (Plain), even with a draft.
  await switchTo(ids.plain);
  const plainItem = (await q(`select id from needs_you where company_id = $1 and kind = 'draft_review' limit 1`, [ids.plain])).rows[0].id;
  for (const p of ['gmail-draft', 'drive']) {
    const r = await api('POST', `/api/inbox/${plainItem}/${p}`, {});
    assert.equal(r.status, 409, p);
    assert.equal(r.body.error, 'not_connected');
  }
  // Another company's draft: 404, nothing reaches Google.
  const before = g.requests.length;
  for (const p of ['gmail-draft', 'drive']) assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/${p}`, {})).status, 404, p);
  assert.equal(g.requests.length, before);

  // High Signal: an applicant page, refused with a plain reason.
  await switchTo(ids.hs);
  const hsItem = (await q(`select id from needs_you where company_id = $1 and kind = 'draft_review' limit 1`, [ids.hs])).rows[0].id;
  for (const p of ['gmail-draft', 'drive']) {
    const r = await api('POST', `/api/inbox/${hsItem}/${p}`, {});
    assert.equal(r.status, 403, p);
    assert.equal(r.body.error, 'highsignal');
    assert.match(r.body.message, /never/);
  }
  // An applicant page shape in a connected blank company: refused too.
  await switchTo(ids.hoops);
  const ap = await makeDraft(ids.hoops, { result: page('app-77'), typeKey: 'general', label: 'Odd page' });
  for (const p of ['gmail-draft', 'drive']) {
    const r = await api('POST', `/api/inbox/${ap.item.id}/${p}`, {});
    assert.equal(r.status, 403, p);
    assert.equal(r.body.error, 'applicant_page');
  }
  assert.equal(g.requests.length, before, 'none of these reached Google');
  for (const p of ['gmail-draft', 'drive']) {
    assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/${p}`, {}, { csrf: false })).status, 403);
    assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/${p}`, {}, { jar: {} })).status, 401);
    assert.equal((await api('POST', `/api/inbox/not-a-uuid/${p}`, {})).status, 404);
  }
});

// ---- tokens: refresh, refusal, reconnect, disconnect -------------------------------------------------

test('access tokens refresh from memory loss and from a 401, without bothering the owner', async () => {
  await switchTo(ids.hoops);
  m.google._clearTokenCache();
  const n = g.requests.filter((r) => r.path === '/token').length;
  assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/gmail-draft`, {})).status, 200);
  const refreshes = g.requests.filter((r) => r.path === '/token').slice(n);
  assert.equal(refreshes.length, 1);
  assert.equal(new URLSearchParams(refreshes[0].body).get('grant_type'), 'refresh_token');
  // Google drops the access token early: one 401, one refresh, the press still works.
  g.access.clear();
  assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/gmail-draft`, {})).status, 200);
  assert.equal(g.requests.filter((r) => r.path === '/token').length, n + 2);
});

test('a refresh refused for any reason but invalid_grant keeps the connection', async () => {
  await switchTo(ids.hoops);
  const conn = await one(`select * from connection where company_id = $1 and status = 'connected'`, [ids.hoops]);
  for (const refusal of [{ status: 401, error: 'invalid_client' }, { status: 400, error: 'invalid_request' }]) {
    g.refreshError = refusal;
    m.google._clearTokenCache();
    const r = await api('POST', `/api/inbox/${ids.hoopsItem}/gmail-draft`, {});
    assert.equal(r.status, 502, JSON.stringify(refusal));
    const after = await one('select * from connection where id = $1', [conn.id]);
    assert.equal(after.status, 'connected', 'still connected');
    assert.notEqual(after.refresh_token, '', 'the token is kept');
  }
  g.refreshError = null;
  m.google._clearTokenCache();
  assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/gmail-draft`, {})).status, 200, 'works again once Google answers');
});

test('a refused refresh asks for a reconnect; Reconnect Google works and keeps the Drive folder', async () => {
  await switchTo(ids.hoops);
  const conn = await one(`select * from connection where company_id = $1 and status = 'connected'`, [ids.hoops]);
  g.refuseRefresh = true;
  m.google._clearTokenCache();
  const r = await api('POST', `/api/inbox/${ids.hoopsItem}/gmail-draft`, {});
  assert.equal(r.status, 409);
  assert.equal(r.body.error, 'needs_reconnect');
  assert.match(r.body.message, /Reconnect Google/);
  const after = await one('select * from connection where id = $1', [conn.id]);
  assert.equal(after.status, 'needs_reconnect');
  assert.equal(after.refresh_token, '', 'the dead token is wiped');
  const ev = (await eventsIn(ids.hoops, 'connection.needs_reconnect')).at(-1);
  assert.equal(ev.actor_type, 'system');
  assert.equal(ev.details.provider, 'google');
  assert.deepEqual((await state()).google, { unlocked: true, status: 'needs_reconnect', connected: false, account_email: 'coach@example.com' });
  assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/drive`)).body.error, 'needs_reconnect');

  g.refuseRefresh = false;
  const { back } = await connect({ email: 'coach@example.com' });
  assert.equal(back.location, '/?google=connected');
  const rows = (await q('select * from connection where company_id = $1 order by connected_at', [ids.hoops])).rows;
  assert.deepEqual(rows.map((x) => x.status), ['disconnected', 'connected']);
  assert.equal(rows[0].refresh_token, '');
  assert.equal(rows[1].drive_folder_id, conn.drive_folder_id, 'same account: the folder is used again');
  assert.equal((await eventsIn(ids.hoops, 'connection.connected')).at(-1).details.reconnected, true);
  assert.equal((await state()).google.status, 'connected');
  const folders = g.folders.size;
  assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/drive`)).status, 200);
  assert.equal(g.folders.size, folders, 'no second folder after a reconnect');
});

test('disconnect revokes at Google, wipes the token, and the buttons stop', async () => {
  await switchTo(ids.hoops);
  const conn = await one(`select * from connection where company_id = $1 and status = 'connected'`, [ids.hoops]);
  const refresh = m.crypto.decryptSecret(conn.refresh_token);
  const r = await api('POST', '/api/connections/google/disconnect');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { unlocked: true, status: 'disconnected', connected: false, account_email: null });
  assert.equal(g.revoked.at(-1), refresh, 'Google was asked to cancel the access');
  const row = await one('select * from connection where id = $1', [conn.id]);
  assert.equal(row.status, 'disconnected');
  assert.equal(row.refresh_token, '');
  assert.ok(row.disconnected_at);
  const ev = (await eventsIn(ids.hoops, 'connection.disconnected')).at(-1);
  assert.equal(ev.actor_type, 'member');
  assert.deepEqual(ev.details, { provider: 'google', account_email: 'coach@example.com', revoked: true });
  assert.equal((await api('POST', `/api/inbox/${ids.hoopsItem}/gmail-draft`, {})).body.error, 'not_connected');
  assert.equal((await api('POST', '/api/connections/google/disconnect')).status, 409);
  assert.equal((await api('POST', '/api/connections/google/disconnect', undefined, { csrf: false })).status, 403);
  // Nothing is deleted.
  assert.equal((await q('select count(*)::int as n from connection where company_id = $1', [ids.hoops])).rows[0].n, 2);
});

test('the redirect address follows PORT, or 4747', () => {
  const saved = m.google.endpoints();
  const savedPort = process.env.PORT;
  m.google._setGoogleEndpoints({ ...saved, redirect: null });
  try {
    delete process.env.PORT;
    assert.equal(m.google.redirectUri(), 'http://127.0.0.1:4747/api/connections/google/callback');
    process.env.PORT = '4800';
    assert.equal(m.google.redirectUri(), 'http://127.0.0.1:4800/api/connections/google/callback');
  } finally {
    if (savedPort === undefined) delete process.env.PORT; else process.env.PORT = savedPort;
    m.google._setGoogleEndpoints(saved);
  }
});

// ---- what must never happen ------------------------------------------------------------------------

/** Every file under dir. */
function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

test('no token, code or secret in any event, response, page or printed line; none at rest in plain text', async () => {
  const secrets = [CLIENT_SECRET, ...g.issued];
  const verifiers = g.requests.filter((r) => r.path === '/token')
    .map((r) => new URLSearchParams(r.body).get('code_verifier')).filter(Boolean);
  secrets.push(...verifiers);
  assert.ok(secrets.length > 10, 'the fake handed out tokens and codes');
  const { rows: events } = await q('select details::text as d, kind from event');
  const { rows: conns } = await q('select * from connection');
  const { rows: states } = await q('select * from oauth_state');
  const stored = [...conns.map((c) => JSON.stringify(c)), ...states.map((s) => JSON.stringify(s))];
  const where = { events: events.map((e) => e.d), responses, printed, stored };
  for (const [name, list] of Object.entries(where)) {
    const all = list.join('\n');
    for (const s of secrets) assert.ok(!all.includes(s), `a secret turned up in ${name}`);
  }
  // State and the status route never carry more than the email.
  await switchTo(ids.asker);
  const s = JSON.stringify((await api('GET', '/api/state')).body.google);
  assert.doesNotMatch(s, /token|secret|refresh|scope/i);
});

test('only the owner routes reach Google: no agent, queue, ticker or job imports the Gmail or Drive code', () => {
  const root = path.join(m.env.ROOT, 'server');
  const rel = (f) => path.relative(root, f).replace(/\\/g, '/');
  const files = walk(root).filter((f) => f.endsWith('.js'));
  const users = files.filter((f) => /google-drafts|putInGmailDrafts|saveToDrive/.test(fs.readFileSync(f, 'utf8'))).map(rel).sort();
  assert.deepEqual(users, ['flow/google-drafts.js', 'routes/google.js']);
  // The token machinery is used only by the Google files themselves.
  const tokenUsers = files.filter((f) => /\b(callGoogle|accessToken|requireConnection)\b/.test(fs.readFileSync(f, 'utf8'))).map(rel).sort();
  assert.deepEqual(tokenUsers, ['flow/google-drafts.js', 'flow/google.js']);
  // Nothing an agent runs, and nothing that runs on its own, imports any Google file.
  const bg = files.filter((f) => /^(agents\/|guide\/ticker|guide\/feeder|flow\/queue|flow\/background|flow\/daily|flow\/recovery)/.test(rel(f)));
  for (const f of bg) assert.doesNotMatch(fs.readFileSync(f, 'utf8'), /from ['"][./]*(flow\/)?google(-drafts)?\.js['"]/, rel(f));
  // The permission gate and the rungs give agents nothing new.
  for (const f of ['agents/gate.js', 'agents/rungs.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /google|gmail|drive\b/i, f);
  }
});

test('no sending exists: no send endpoint or send method anywhere in the server or the client', () => {
  const roots = [path.join(m.env.ROOT, 'server'), path.join(m.env.ROOT, 'client', 'src')];
  const bad = [/\/send\b/i, /\b(messages|drafts)\s*\.\s*send\b/i, /\b(messages|drafts):send\b/i, /users\.(messages|drafts)\.send/i];
  for (const r of roots) {
    for (const f of walk(r).filter((x) => /\.(js|jsx)$/.test(x))) {
      const text = fs.readFileSync(f, 'utf8');
      for (const re of bad) assert.doesNotMatch(text, re, `${path.relative(m.env.ROOT, f)} has ${re}`);
    }
  }
});

test('agents never get the Google client: it is kept out of every agent process', async () => {
  const { childEnv } = await import('../server/agents/runner.js');
  const { sdkEnv } = await import('../server/agents/worker.js');
  const env = childEnv({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'sec', PATH: '/bin' });
  assert.equal(env.GOOGLE_CLIENT_SECRET, '');
  assert.equal(env.GOOGLE_CLIENT_ID, '');
  const se = sdkEnv({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'sec', HOME: '/h' });
  assert.ok(!('GOOGLE_CLIENT_SECRET' in se));
  assert.ok(!('GOOGLE_CLIENT_ID' in se));
});

test('plain words: labels exist and no em dashes in what people or Chief read', () => {
  const read = (...p) => fs.readFileSync(path.join(m.env.ROOT, ...p), 'utf8');
  const activity = read('client', 'src', 'components', 'Activity.jsx');
  const chat = read('server', 'flow', 'chat.js');
  for (const [kind, label] of [
    ['draft.copied', 'Draft copied'], ['draft.gmail_drafted', 'Draft put in Gmail drafts'], ['draft.drive_saved', 'Draft saved to Drive'],
    ['connection.connected', 'Google connected'], ['connection.disconnected', 'Google disconnected'],
    ['connection.needs_reconnect', 'Google needs a reconnect'],
  ]) {
    assert.ok(activity.includes(`'${kind}': '${label}'`), `Activity: ${kind}`);
    assert.ok(chat.includes(`'${kind}': '${label}'`), `chat: ${kind}`);
  }
  for (const f of [
    ['server', 'flow', 'google.js'], ['server', 'flow', 'google-drafts.js'], ['server', 'routes', 'google.js'],
    ['server', 'chief', 'guide.js'], ['server', 'chief', 'prompts.js'], ['config', 'frameworks', 'founder.json'],
    ['docs', 'google-setup.md'], ['client', 'src', 'components', 'DraftPage.jsx'], ['client', 'src', 'components', 'Profile.jsx'],
    ['client', 'src', 'components', 'OfferCard.jsx'], ['client', 'src', 'App.jsx'],
  ]) {
    assert.doesNotMatch(read(...f), /—/, f.join('/'));
  }
});
