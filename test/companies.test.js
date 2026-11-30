// Companies (CONTRACTS M.1 to M.6): one owner login, a current company in the session, making,
// switching, archiving and restoring companies, archived companies doing nothing, the total spend
// cap across companies, the Claude status per computer, and the upgrade of a Phase 1.2 install.
// Runs through the HTTP API with the real simulated runner (forked worker, real gate), on its own
// throwaway databases.
process.env.NIGHTSHIFT_SIMULATE = '1';
process.env.NIGHTSHIFT_SIMULATE_DELAY_MS = '0';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createTestDb } from './helpers/testdb.js';

let db;
let server;
let base;
let m;
let tmp;
const jobs = [];
const checks = [];
let checkEmail = 'owner@example.com';

const OWNER = 'Coach Dana';
const PASSWORD = 'correct horse';
const CLUB = 'Downtown Hoops Kids Club';
const main = { cookie: null };

async function api(method, p, body, jar = main, { csrf = true } = {}) {
  const headers = {};
  if (csrf) headers['x-nightshift'] = '1';
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (jar?.cookie) headers.cookie = jar.cookie;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && jar) jar.cookie = setCookie.split(';')[0];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json };
}

async function waitFor(fn, what, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const q = (text, params) => m.pool.query(text, params);
const state = async (jar = main) => (await api('GET', '/api/state', undefined, jar)).body;
const companyRow = async (id) => (await q('select * from company where id = $1', [id])).rows[0];
const eventsIn = async (cid, kind) => (await q('select * from event where company_id = $1 and kind = $2 order by id', [cid, kind])).rows;

const companyBody = (over = {}) => ({
  name: 'Hoops Club',
  description: 'Weekend basketball for kids.',
  template: 'blank',
  workspace_dir: tmp,
  red_lines: ['No agent contacts a parent.'],
  web_search: false,
  ...over,
});

// Ids by role, filled in as the tests go.
const ids = {};

before(async () => {
  db = await createTestDb();
  m = {
    config: (await import('../server/config.js')).config,
    app: await import('../server/app.js'),
    runs: await import('../server/flow/runs.js'),
    runner: await import('../server/agents/runner.js'),
    pool: await import('../server/db/pool.js'),
    log: await import('../server/events/log.js'),
    background: await import('../server/flow/background.js'),
    sse: await import('../server/sse.js'),
    company: await import('../server/flow/company.js'),
    companies: await import('../server/flow/companies.js'),
    recovery: await import('../server/flow/recovery.js'),
    queue: await import('../server/flow/queue.js'),
    spend: await import('../server/flow/spend.js'),
    standing: await import('../server/flow/standing.js'),
    keyring: await import('../server/flow/keyring.js'),
    feeder: await import('../server/guide/feeder.js'),
    ticker: await import('../server/guide/ticker.js'),
    claude: await import('../server/flow/claude.js'),
    passwords: await import('../server/auth/passwords.js'),
    sessions: await import('../server/auth/sessions.js'),
    env: await import('../server/env.js'),
  };
  m.runs.setRunner(async (job, opts) => {
    jobs.push(job);
    return m.runner.runJob(job, opts);
  });
  m.claude.setCheckRunner(async (job) => {
    checks.push(job);
    return {
      ok: true, run_id: job.run_id, simulated: false, text: '', error: null, tool_calls: [], api_key_source: 'oauth', usage: null,
      structured: { state: 'connected', email: checkEmail, plan: 'max', source: 'oauth', message: null },
    };
  });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-companies-'));
  // As at server start: recovery writes the config's caps and models onto the seeded rows.
  await m.recovery.recover();
  server = http.createServer(m.app.createApp());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  m.runs.setRunner(null);
  m.claude.setCheckRunner(null);
  m.ticker.setTickerHooks(null);
  await m.background.settled();
  m.sse.closeStreams();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await m.pool.closePools();
  await new Promise((r) => setTimeout(r, 250));
  await db.drop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Everything a fresh company is made of, without ids, names and times. */
async function signature(cid) {
  const c = await companyRow(cid);
  const { rows: agents } = await q(
    `select kind, name, playbook, model, daily_cap_usd, status, retired, specialist, task_type_id is null as no_type, lessons
       from agent where company_id = $1 order by kind, playbook`, [cid]);
  const { rows: types } = await q(
    'select key, label, playbook, specialist_agent_id is null as no_specialist from task_type where company_id = $1 order by key', [cid]);
  const { rows: trust } = await q(
    `select a.playbook, t.key, tr.rung, tr.streak, tr.since_sample, tr.promoted_at
       from trust tr join agent a on a.id = tr.agent_id join task_type t on t.id = tr.task_type_id
      where tr.company_id = $1 order by t.key`, [cid]);
  const { rows: modules } = await q(
    'select module, status, snoozed_until, unlocked_at from module_state where company_id = $1 order by module', [cid]);
  const { rows: threads } = await q('select title from thread where company_id = $1', [cid]);
  const { rows: parts } = await q(
    'select participant_type from thread_participant where company_id = $1 order by participant_type', [cid]);
  const { rows: owners } = await q(
    `select role, account_id is not null as linked from member where company_id = $1`, [cid]);
  const { rows: setUp } = await q(
    `select details from event where company_id = $1 and kind = 'company.set_up'`, [cid]);
  const counts = {};
  for (const t of ['brief', 'task', 'load_item', 'offer', 'needs_you', 'message', 'access_grant', 'pending_action', 'boss']) {
    counts[t] = (await q(`select count(*)::int as n from ${t} where company_id = $1`, [cid])).rows[0].n;
  }
  return {
    company: {
      framework: c.framework, template: c.template, web_search: c.web_search, setup_done: c.setup_done,
      red_lines: c.red_lines, spend_caps: c.spend_caps, timezone: c.timezone, test_mode: c.test_mode,
      workspace_dir: c.workspace_dir, description: c.description, archived: c.archived_at !== null,
    },
    agents, types, trust, modules, threads, parts, owners, set_up: setUp.map((e) => e.details), counts,
  };
}

// ---- unit ----------------------------------------------------------------------------------

test('slugify: plain, accents, empty', () => {
  assert.equal(m.companies.slugify('Downtown Hoops Club!'), 'downtown-hoops-club');
  assert.equal(m.companies.slugify('  Café   Ünion  '), 'cafe-union');
  assert.equal(m.companies.slugify('***'), 'company');
});

// ---- setup and login -----------------------------------------------------------------------

test('setup creates the owner login, linked to the owner and the session', async () => {
  assert.equal((await state()).stage, 'setup');
  const r = await api('POST', '/api/setup', {
    name: OWNER, password: PASSWORD,
    company: { name: CLUB, description: 'Weekend basketball for kids.', template: 'blank', workspace_dir: tmp, red_lines: ['No agent contacts a parent.'], web_search: false },
  });
  assert.equal(r.status, 201);
  const { rows: accounts } = await q('select * from owner_account');
  assert.equal(accounts.length, 1);
  const account = accounts[0];
  assert.equal(account.name, OWNER);
  assert.ok(await m.passwords.verifyPassword(PASSWORD, account.password_hash));
  const seeded = await m.company.seededCompany();
  ids.A = seeded.id;
  ids.account = account.id;
  assert.equal(account.last_company_id, ids.A);
  const { rows: [owner] } = await q(`select * from member where company_id = $1 and role = 'owner'`, [ids.A]);
  assert.equal(owner.account_id, account.id);
  const { rows: sessions } = await q('select * from session');
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].account_id, account.id);

  // Once there is an account, setup is closed, even with a company in the body.
  const again = await api('POST', '/api/setup', { name: 'X', password: 'another password' }, { cookie: null });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, 'already_set_up');
});

test('State: account, companies, company id and spend totals', async () => {
  const s = await state();
  assert.equal(s.stage, 'name_chief');
  assert.deepEqual(s.account, { name: OWNER });
  assert.deepEqual(s.companies, { count: 1, needs_you_elsewhere: 0 });
  assert.equal(s.company.id, ids.A);
  assert.equal(s.company.name, CLUB);
  assert.deepEqual(s.spend, { today_usd: 0, cap_usd: 10, total_today_usd: 0, total_cap_usd: m.config.spend.total_daily_cap_usd });
  // Without a session: the login page shows only the stage and the company name.
  const anon = await state({ cookie: null });
  assert.deepEqual(Object.keys(anon).sort(), ['company', 'simulate', 'stage']);
  assert.equal(anon.stage, 'login');
  assert.deepEqual(anon.company, { name: CLUB });
});

// ---- making companies ----------------------------------------------------------------------

test('a new blank company is built exactly as a fresh install is after setup', async () => {
  assert.equal((await api('POST', '/api/companies', companyBody(), main, { csrf: false })).status, 403);
  assert.equal((await api('POST', '/api/companies', companyBody({ name: '' }))).status, 400);
  assert.equal((await api('POST', '/api/companies', companyBody({ template: 'other' }))).status, 400);
  assert.equal((await api('POST', '/api/companies', companyBody({ workspace_dir: 'relative/path' }))).body.error, 'bad_folder');
  assert.equal((await api('POST', '/api/companies', companyBody(), { cookie: null })).status, 401);

  const r = await api('POST', '/api/companies', companyBody());
  assert.equal(r.status, 201);
  ids.B = r.body.company.id;
  assert.equal(r.body.company.name, 'Hoops Club');
  assert.equal(r.body.company.template, 'blank');
  assert.equal(r.body.company.folder, fs.realpathSync(tmp));
  assert.deepEqual(r.body.companies.map((c) => [c.id, c.current, c.archived]), [[ids.A, false, false], [ids.B, true, false]]);

  const b = await companyRow(ids.B);
  assert.equal(b.slug, 'hoops-club');
  assert.equal(b.timezone, (await companyRow(ids.A)).timezone);

  // Same rows as the seeded company that setup made, apart from its name.
  assert.deepEqual(await signature(ids.B), await signature(ids.A));
  const sig = await signature(ids.B);
  assert.deepEqual(sig.agents.map((a) => [a.kind, a.name, a.playbook, a.retired]), [
    ['chief', null, 'chief', false],
    ['worker', 'Applicant Reader', 'applicant-review', true],
    ['worker', 'Drafter', 'general-draft', false],
  ]);
  assert.deepEqual(sig.trust.map((t) => [t.playbook, t.key, t.rung]), [['applicant-review', 'applicant_review', 'shadow'], ['general-draft', 'general', 'shadow']]);
  assert.equal(sig.modules.find((x) => x.module === 'map').status, 'unlocked');
  assert.ok(sig.modules.filter((x) => x.module !== 'map').every((x) => x.status === 'locked'));
  assert.deepEqual(sig.parts.map((p) => p.participant_type), ['agent', 'member']);

  // The owner here is the account's, with no password of its own.
  const { rows: [owner] } = await q(`select * from member where company_id = $1 and role = 'owner'`, [ids.B]);
  assert.equal(owner.name, OWNER);
  assert.equal(owner.password_hash, null);
  assert.equal(owner.account_id, ids.account);

  // The log of the new company: made, owner, set up, switched to.
  const kinds = (await q('select kind, details from event where company_id = $1 order by id', [ids.B])).rows;
  assert.deepEqual(kinds.map((e) => e.kind), ['company.created', 'owner.created', 'company.set_up', 'session.switched']);
  assert.deepEqual(kinds[0].details, { template: 'blank' });
  assert.deepEqual(kinds[3].details, { from: ids.A });

  // The session is in the new company now, on its day one.
  const s = await state();
  assert.equal(s.company.id, ids.B);
  assert.equal(s.stage, 'name_chief');
  assert.equal(s.day, 1);
  assert.equal(s.me.id, owner.id);
  assert.deepEqual(s.companies, { count: 2, needs_you_elsewhere: 0 });
  assert.equal((await q('select last_company_id from owner_account')).rows[0].last_company_id, ids.B);
  assert.equal(s.agents.length, 1, 'only the Drafter is listed');
  assert.equal(s.agents[0].name, 'Drafter');
});

test('a High Signal company is the sample; only one may exist; at most max_active', async () => {
  const r = await api('POST', '/api/companies', { name: 'High Signal', template: 'highsignal' });
  assert.equal(r.status, 201);
  ids.H = r.body.company.id;
  const h = await companyRow(ids.H);
  assert.equal(h.template, 'highsignal');
  assert.equal(h.web_search, true);
  assert.equal(h.slug, 'high-signal-2');
  assert.deepEqual(h.red_lines, [...m.company.HIGH_SIGNAL_RED_LINES]);
  const { rows: workers } = await q(`select name, retired from agent where company_id = $1 and kind = 'worker' order by created_at`, [ids.H]);
  assert.deepEqual(workers, [{ name: 'Applicant Reader', retired: false }, { name: 'Drafter', retired: false }]);
  assert.equal((await state()).company.id, ids.H);

  const again = await api('POST', '/api/companies', { name: 'Signal Two', template: 'highsignal' });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, 'highsignal_exists');

  const saved = m.config.companies.max_active;
  m.config.companies.max_active = 3;
  try {
    const full = await api('POST', '/api/companies', companyBody({ name: 'One Too Many' }));
    assert.equal(full.status, 409);
    assert.equal(full.body.error, 'too_many');
  } finally {
    m.config.companies.max_active = saved;
  }
  assert.equal((await q('select count(*)::int as n from company')).rows[0].n, 3);
});

test('switch moves the session, remembers it, and logs session.switched', async () => {
  assert.equal((await api('POST', `/api/companies/${crypto.randomUUID()}/switch`)).status, 404);
  assert.equal((await api('POST', '/api/companies/nope/switch')).status, 404);
  const r = await api('POST', `/api/companies/${ids.A}/switch`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true });
  const s = await state();
  assert.equal(s.company.id, ids.A);
  assert.equal(s.company.name, CLUB);
  assert.equal((await q('select last_company_id from owner_account')).rows[0].last_company_id, ids.A);
  const sw = await eventsIn(ids.A, 'session.switched');
  assert.deepEqual(sw.at(-1).details, { from: ids.H });

  const list = (await api('GET', '/api/companies')).body.companies;
  assert.deepEqual(list.map((c) => [c.name, c.current, c.template]), [
    [CLUB, true, 'blank'], ['Hoops Club', false, 'blank'], ['High Signal', false, 'highsignal'],
  ]);
  assert.ok(list.every((c) => typeof c.needs_you === 'number' && c.created_at && c.description !== undefined));
});

test('PATCH /api/company renames the current company', async () => {
  assert.equal((await api('PATCH', '/api/company', { name: '' })).status, 400);
  const r = await api('PATCH', '/api/company', { name: 'Hoops Kids' });
  assert.equal(r.status, 200);
  assert.equal(r.body.company.name, 'Hoops Kids');
  assert.deepEqual((await eventsIn(ids.A, 'company.updated')).at(-1).details, { fields: ['name'] });
  assert.equal((await api('PATCH', '/api/company', { name: CLUB })).status, 200);
});

test('login opens the company used last', async () => {
  assert.equal((await api('POST', `/api/companies/${ids.B}/switch`)).status, 200);
  assert.equal((await api('POST', '/api/logout')).status, 200);
  assert.equal((await state()).stage, 'login');
  assert.equal((await api('POST', '/api/login', { password: 'wrong password' })).status, 401);
  const r = await api('POST', '/api/login', { password: PASSWORD });
  assert.equal(r.status, 200);
  const s = await state();
  assert.equal(s.company.id, ids.B);
  assert.equal(s.account.name, OWNER);
  const logins = await eventsIn(ids.B, 'session.login');
  assert.equal(logins.length, 1, 'the login is logged on the company it opened');
});

// ---- Claude connection per computer ----------------------------------------------------------

test('a Claude check writes the same status to every active company, logged once', async () => {
  const r = await api('POST', '/api/claude/check', { depth: 'light' });
  assert.equal(r.status, 200);
  assert.equal(r.body.claude.state, 'test_mode', 'test mode is locked on by the environment');
  const { rows } = await q('select company_id, state, email from claude_status order by company_id');
  assert.deepEqual(new Set(rows.map((x) => x.company_id)), new Set([ids.A, ids.B, ids.H]));
  assert.ok(rows.every((x) => x.state === 'connected' && x.email === 'owner@example.com'));
  const { rows: logged } = await q(`select company_id from event where kind = 'claude.checked'`);
  assert.deepEqual(logged.map((e) => e.company_id), [ids.B]);
  // The start-up check runs once for the computer, not once per company (skipped in test mode).
  const n = checks.length;
  process.env.NIGHTSHIFT_SIMULATE = '0';
  try {
    await m.claude.startupCheck();
  } finally {
    process.env.NIGHTSHIFT_SIMULATE = '1';
  }
  assert.equal(checks.length, n + 1);
});

// ---- archive and restore -------------------------------------------------------------------

test('archiving the current company switches away; another tab moves on its next request', async () => {
  // A second tab, signed in, working in High Signal.
  const tab = { cookie: null };
  assert.equal((await api('POST', '/api/login', { password: PASSWORD }, tab)).status, 200);
  assert.equal((await api('POST', `/api/companies/${ids.H}/switch`, undefined, tab)).status, 200);
  assert.equal((await state(tab)).company.id, ids.H);

  // Main tab is in Hoops Club (B) and archives it.
  assert.equal((await state()).company.id, ids.B);
  const r = await api('POST', `/api/companies/${ids.B}/archive`);
  assert.equal(r.status, 200);
  assert.equal(r.body.switched_to, ids.A, 'the oldest other active company');
  assert.ok((await companyRow(ids.B)).archived_at);
  assert.equal((await eventsIn(ids.B, 'company.archived')).length, 1);
  let s = await state();
  assert.equal(s.company.id, ids.A);
  assert.equal(s.companies.count, 2);
  const list = (await api('GET', '/api/companies')).body.companies;
  assert.deepEqual(list.map((c) => [c.id, c.archived]), [[ids.A, false], [ids.H, false], [ids.B, true]]);
  assert.equal((await api('POST', `/api/companies/${ids.B}/switch`)).body.error, 'archived');

  // Main tab archives High Signal while the second tab is in it.
  assert.equal((await api('POST', `/api/companies/${ids.H}/archive`)).status, 200);
  s = await state(tab);
  assert.equal(s.company.id, ids.A, 'the other tab moved to an active company');
  assert.equal(s.stage, 'name_chief');

  // A check now leaves the archived companies alone.
  checkEmail = 'second@example.com';
  await api('POST', '/api/claude/check', {});
  const { rows } = await q('select company_id, email from claude_status');
  const by = Object.fromEntries(rows.map((x) => [x.company_id, x.email]));
  assert.equal(by[ids.A], 'second@example.com');
  assert.equal(by[ids.B], 'owner@example.com');
  assert.equal(by[ids.H], 'owner@example.com');
  checkEmail = 'owner@example.com';
});

test('the last active company cannot be archived; restore brings one back, within max_active', async () => {
  const last = await api('POST', `/api/companies/${ids.A}/archive`);
  assert.equal(last.status, 409);
  assert.equal(last.body.error, 'last_company');
  assert.equal((await companyRow(ids.A)).archived_at, null);

  const saved = m.config.companies.max_active;
  m.config.companies.max_active = 1;
  try {
    const full = await api('POST', `/api/companies/${ids.H}/restore`);
    assert.equal(full.status, 409);
    assert.equal(full.body.error, 'too_many');
  } finally {
    m.config.companies.max_active = saved;
  }
  // Restoring the High Signal company is fine: the row already exists.
  const r = await api('POST', `/api/companies/${ids.H}/restore`);
  assert.equal(r.status, 200);
  assert.equal((await companyRow(ids.H)).archived_at, null);
  assert.equal((await eventsIn(ids.H, 'company.restored')).length, 1);
  // Its Claude status caught up with the computer's.
  assert.equal((await q('select email from claude_status where company_id = $1', [ids.H])).rows[0].email, 'second@example.com');
  assert.equal((await state()).companies.count, 2);
  assert.equal((await state()).company.id, ids.A, 'restore does not switch');
});

test('an archived company does nothing: ticker, queue, polls, grants, feed and runAgent', async () => {
  // A queued task in the archived Hoops Club (B).
  const { rows: [tt] } = await q(`select id from task_type where company_id = $1 and key = 'general'`, [ids.B]);
  const { rows: [drafter] } = await q(`select * from agent where company_id = $1 and playbook = 'general-draft'`, [ids.B]);
  const { rows: [brief] } = await q(
    `insert into brief (company_id, task_type_id, state, goal, worker_agent_id, confirmed_at)
     values ($1, $2, 'confirmed', 'Draft the practice plan', $3, now()) returning id`, [ids.B, tt.id, drafter.id]);
  const { rows: [task] } = await q(
    `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label)
     values ($1, $2, $3, $4, 'plan', 'Practice plan') returning id`, [ids.B, brief.id, tt.id, drafter.id]);

  const calls = [];
  const rec = (name) => async (company) => { calls.push([name, company.id]); return 0; };
  m.ticker.setTickerHooks({
    askDailyQuestion: rec('ask'), pollStanding: rec('poll'), expireGrants: rec('expire'),
    feedSample: rec('feed'), endDueBosses: rec('boss'), evaluate: rec('evaluate'),
  });
  try {
    await m.ticker.tickNow();
    await m.ticker.tickIdle();
  } finally {
    m.ticker.setTickerHooks(null);
  }
  const ticked = new Set(calls.map((c) => c[1]));
  assert.ok(ticked.has(ids.A) && ticked.has(ids.H), 'active companies tick');
  assert.ok(!ticked.has(ids.B), 'the archived company is skipped');
  assert.equal((await eventsIn(ids.B, 'day.started')).length, 0);

  const b = await companyRow(ids.B);
  assert.equal(await m.standing.pollStanding(b), 0);
  assert.equal(await m.keyring.expireGrants(b), 0);
  assert.equal(await m.feeder.feedSample(b), 0);

  const before = jobs.length;
  await m.queue.kickQueue(ids.B);
  await m.queue.queueIdle(ids.B);
  assert.equal((await q('select state from task where id = $1', [task.id])).rows[0].state, 'queued');

  const r = await m.runs.runAgent({
    company: b, agent: drafter, purpose: 'general_draft', rung: 'shadow',
    input: { item: { title: 'x', detail: '' } }, subject: { type: 'task', id: task.id },
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'archived');
  assert.equal(jobs.length, before, 'no process was started');
  assert.equal((await eventsIn(ids.B, 'agent.run.started')).length, 0);

  // Restored, the waiting task runs.
  assert.equal((await api('POST', `/api/companies/${ids.B}/restore`)).status, 200);
  await waitFor(async () => (await q('select state from task where id = $1', [task.id])).rows[0].state === 'needs_you', 'the task to run');
  assert.equal(jobs.at(-1).company_id, ids.B);
  await m.queue.queueIdle(ids.B);
});

// ---- spend in total ------------------------------------------------------------------------

test('the total cap blocks across companies, and a raise of the total lets work go on', async () => {
  const agentOf = async (cid, playbook) => (await q('select * from agent where company_id = $1 and playbook = $2', [cid, playbook])).rows[0];
  const spent = (cid, agent, cost_usd) => m.log.logEvent({
    company_id: cid, actor_type: 'agent', actor_id: agent.id, kind: 'agent.run.finished',
    details: { run_id: crypto.randomUUID(), purpose: 'test' }, model: 'test-model', tokens_in: 1, tokens_out: 1, cost_usd,
  });
  // A: 4 + 2 = 6, B: 4.5. Each company and each agent is under its own cap; together 10.5.
  await spent(ids.A, await agentOf(ids.A, 'chief'), 4);
  await spent(ids.A, await agentOf(ids.A, 'general-draft'), 2);
  await spent(ids.B, await agentOf(ids.B, 'chief'), 4.5);

  const b = await companyRow(ids.B);
  const drafterB = await agentOf(ids.B, 'general-draft');
  const check = await m.spend.checkSpend(b, drafterB);
  assert.equal(check.blocked, true);
  assert.equal(check.scope, 'total');
  assert.equal(check.today_usd, 10.5);
  assert.equal(check.cap_usd, 10);
  assert.equal(check.company_today_usd, 4.5);

  const before = jobs.length;
  const r = await m.runs.runAgent({
    company: b, agent: drafterB, purpose: 'general_draft', rung: 'shadow',
    input: { item: { title: 'x', detail: '' } }, subject: { type: 'task', id: crypto.randomUUID() },
  });
  assert.equal(r.status, 'blocked');
  assert.equal(jobs.length, before);
  const { rows: [item] } = await q(`select * from needs_you where company_id = $1 and kind = 'spend_cap' and state = 'open'`, [ids.B]);
  assert.equal(item.body.scope, 'total');
  assert.match(item.body.message, /^All your companies together reached \$10\.00 today\./);

  // A hits the same wall with a task of its own: its own total item, its task parked.
  const { rows: [ttA] } = await q(`select id from task_type where company_id = $1 and key = 'general'`, [ids.A]);
  const drafterA = await agentOf(ids.A, 'general-draft');
  const { rows: [briefA] } = await q(
    `insert into brief (company_id, task_type_id, state, goal, worker_agent_id, confirmed_at)
     values ($1, $2, 'confirmed', 'Draft the rota', $3, now()) returning id`, [ids.A, ttA.id, drafterA.id]);
  const { rows: [taskA] } = await q(
    `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label)
     values ($1, $2, $3, $4, 'rota', 'Coach rota') returning id`, [ids.A, briefA.id, ttA.id, drafterA.id]);
  await m.queue.kickQueue(ids.A);
  await m.queue.queueIdle(ids.A);
  assert.equal((await q('select state from task where id = $1', [taskA.id])).rows[0].state, 'blocked');
  const { rows: [itemA] } = await q(`select * from needs_you where company_id = $1 and kind = 'spend_cap' and state = 'open'`, [ids.A]);
  assert.equal(itemA.body.scope, 'total');

  // From A, the avatar dot: one open item elsewhere. Totals in State.
  let s = await state();
  assert.equal(s.company.id, ids.A);
  assert.ok(s.companies.needs_you_elsewhere >= 1);
  assert.equal(s.spend.total_today_usd, 10.5);
  assert.equal(s.spend.total_cap_usd, 10);
  assert.equal(s.spend.today_usd, 6);

  // Raise it from B's Needs You.
  assert.equal((await api('POST', `/api/companies/${ids.B}/switch`)).status, 200);
  const res = await api('POST', `/api/inbox/${item.id}/resolve`, { action: 'raise_cap' });
  assert.equal(res.status, 200);
  const raised = await eventsIn(ids.B, 'spend.cap_raised');
  assert.deepEqual(raised.map((e) => e.details), [{ scope: 'total', amount_usd: m.config.spend.raise_step_usd }]);
  const after = await m.spend.checkSpend(b, drafterB);
  assert.equal(after.blocked, false);
  assert.equal(after.total_cap_usd, 10 + m.config.spend.raise_step_usd);
  assert.equal(after.company_cap_usd, m.config.spend.company_daily_cap_usd, 'a raise of the total leaves the company cap');
  s = await state();
  assert.equal(s.spend.total_cap_usd, 10 + m.config.spend.raise_step_usd);
  assert.equal((await m.spend.checkSpend(await companyRow(ids.A), await agentOf(ids.A, 'chief'))).blocked, false);

  // The one raise closed A's total item too, logged in A, and A's parked task ran.
  const { rows: [closedA] } = await q('select state, resolution from needs_you where id = $1', [itemA.id]);
  assert.deepEqual(closedA, { state: 'resolved', resolution: 'raise_cap' });
  const resolvedA = (await eventsIn(ids.A, 'needs_you.resolved')).filter((e) => e.subject_id === itemA.id);
  assert.equal(resolvedA.length, 1);
  assert.deepEqual(resolvedA[0].details, { kind: 'spend_cap', action: 'raise_cap', by: 'total_raise', from_company: ids.B });
  assert.equal(resolvedA[0].actor_type, 'member');
  await waitFor(async () => (await q('select state from task where id = $1', [taskA.id])).rows[0].state === 'needs_you', "A's task to run");
  const { rows: allRaises } = await q(`select company_id from event where kind = 'spend.cap_raised'`);
  assert.deepEqual(allRaises.map((e) => e.company_id), [ids.B], 'the total is raised once');
  assert.equal(s.spend.total_cap_usd, 10 + m.config.spend.raise_step_usd);
  await m.background.settled();
  assert.equal((await api('POST', `/api/companies/${ids.A}/switch`)).status, 200);
});

// ---- live updates --------------------------------------------------------------------------

function openStream(jar) {
  const ctrl = new AbortController();
  const out = { text: '', close: () => ctrl.abort() };
  out.ready = fetch(base + '/api/stream', { headers: { cookie: jar.cookie }, signal: ctrl.signal }).then(async (res) => {
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          out.text += dec.decode(value);
        }
      } catch { /* aborted */ }
    })();
    await waitFor(() => out.text.includes('retry:'), 'the stream to open');
  });
  return out;
}

test('SSE: a stream stays with the company it opened in; after a switch a new one follows', async () => {
  assert.equal((await state()).company.id, ids.A);
  const first = openStream(main);
  await first.ready;
  assert.equal((await api('POST', `/api/companies/${ids.B}/switch`)).status, 200);
  const second = openStream(main);
  await second.ready;
  try {
    await m.log.logEvent({ company_id: ids.B, actor_type: 'system', kind: 'test.in_b' });
    await m.log.logEvent({ company_id: ids.A, actor_type: 'system', kind: 'test.in_a' });
    await waitFor(() => second.text.includes('test.in_b'), 'the new stream to see B');
    await waitFor(() => first.text.includes('test.in_a'), 'the old stream to see A');
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(!first.text.includes('test.in_b'), "B's events never reach a stream opened in A");
    assert.ok(!second.text.includes('test.in_a'), "A's events never reach a stream opened in B");
  } finally {
    first.close();
    second.close();
  }
  assert.equal((await api('POST', `/api/companies/${ids.A}/switch`)).status, 200);
});

// ---- upgrade -------------------------------------------------------------------------------

test('upgrade: a Phase 1.2 install with an owner gets the account; the old password and session work', async () => {
  await m.background.settled();
  m.sse.closeStreams();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await m.pool.closePools();

  const name = 'nightshift_upgrade_' + crypto.randomBytes(5).toString('hex');
  const admin = m.pool.adminPool();
  await admin.query(`create database ${name}`);
  await admin.query(`grant connect on database ${name} to nightshift_app`);
  const dbAdmin = m.pool.adminPool(name);
  const dir = path.join(m.env.ROOT, 'server', 'db', 'migrations');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const upgrade = files.find((f) => f.startsWith('006'));
  assert.ok(upgrade, 'migration 006 exists');
  const savedUrl = process.env.DATABASE_URL;
  const token = crypto.randomBytes(32).toString('base64url');
  try {
    for (const f of files.filter((x) => x < upgrade)) await dbAdmin.query(fs.readFileSync(path.join(dir, f), 'utf8'));
    // A Phase 1.2 owner, set up as High Signal, with a live session.
    const hash = await m.passwords.hashPassword('old password 1');
    const { rows: [owner] } = await dbAdmin.query(
      `insert into member (company_id, name, role, password_hash)
       select id, 'Old Owner', 'owner', $1 from company where slug = 'high-signal' returning id, company_id`, [hash]);
    await dbAdmin.query(`update company set template = 'highsignal', web_search = true, setup_done = true where id = $1`, [owner.company_id]);
    await dbAdmin.query(
      `insert into session (id, company_id, member_id, expires_at) values ($1, $2, $3, now() + interval '1 day')`,
      [m.sessions.hashToken(token), owner.company_id, owner.id]);
    await dbAdmin.query(fs.readFileSync(path.join(dir, upgrade), 'utf8'));

    const { rows: accounts } = await dbAdmin.query('select * from owner_account');
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].name, 'Old Owner');
    assert.equal(accounts[0].last_company_id, owner.company_id);
    assert.equal((await dbAdmin.query('select account_id from member where id = $1', [owner.id])).rows[0].account_id, accounts[0].id);
    assert.equal((await dbAdmin.query('select account_id from session')).rows[0].account_id, accounts[0].id);
    // Then every later migration, as the server's own migrate step does on start.
    for (const f of files.filter((x) => x > upgrade)) await dbAdmin.query(fs.readFileSync(path.join(dir, f), 'utf8'));

    const url = new URL(savedUrl);
    url.pathname = '/' + name;
    process.env.DATABASE_URL = url.toString();
    server = http.createServer(m.app.createApp());
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;

    // The session from before the upgrade still works.
    const old = { cookie: `ns_session=${token}` };
    let s = await state(old);
    assert.equal(s.company.id, owner.company_id);
    assert.deepEqual(s.account, { name: 'Old Owner' });
    assert.deepEqual(s.companies, { count: 1, needs_you_elsewhere: 0 });

    // So does the old password.
    const jar = { cookie: null };
    assert.equal((await state(jar)).stage, 'login');
    assert.equal((await api('POST', '/api/login', { password: 'old password 1' }, jar)).status, 200);
    s = await state(jar);
    assert.equal(s.stage, 'name_chief');
    assert.equal(s.company.id, owner.company_id);
    assert.equal(s.me.id, owner.id);
    assert.equal((await api('POST', '/api/setup', { name: 'X', password: 'another password' }, { cookie: null })).body.error, 'already_set_up');
  } finally {
    await m.background.settled();
    m.sse.closeStreams();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await m.pool.closePools();
    process.env.DATABASE_URL = savedUrl;
    await dbAdmin.end();
    await new Promise((r) => setTimeout(r, 250));
    await admin.query(`drop database if exists ${name} with (force)`);
    await admin.end();
    // after() closes a server again: give it one that is already listening.
    server = http.createServer(m.app.createApp());
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
  }
});
