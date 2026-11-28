// Claude connection in the app (K.1 to K.4) through the HTTP API on a throwaway database: the
// test-mode switch, checks and their stored status, the run pre-check, and Connect. No Claude
// login exists where tests run, so the check runner, the agent runner and the launcher are fakes.
process.env.NIGHTSHIFT_SIMULATE = '0';

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTestDb } from './helpers/testdb.js';

let db;
let server;
let origin;
let m;
let cookie = '';
let companyId;

// Agent runs: recorded, never forked.
const jobs = [];
// Connection checks: whatever `nextCheck` answers.
let nextCheck = null;
let checkCalls = 0;
// Windows launches: recorded, never spawned.
const launches = [];

let fakeRunner = null;
const usage = { model: 'm', tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0, cost_usd: 0.01, web_searches: 0, num_turns: 1, duration_ms: 1 };
const page = (id) => ({
  applicant_id: id, headline: 'h', summary: 's',
  rule_checks: ['revenue', 'role', 'track_record'].map((rule) => ({ rule, status: 'unclear', evidence: '', note: '' })),
  unverified: [], questions: [], web_checks: [], sources: ['application record'],
});

async function call(method, p, body, { csrf = true } = {}) {
  const headers = { 'content-type': 'application/json', cookie };
  if (csrf) headers['x-nightshift'] = '1';
  const res = await fetch(origin + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const set = res.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const state = async () => (await call('GET', '/api/state')).json;

async function waitFor(fn, what, timeoutMs = 10_000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** A minimal fake SDK: accountInfo answers `account`; a released prompt gets `answer`. */
function fakeSdk(account, { answer } = {}) {
  return {
    query({ prompt }) {
      async function* gen() {
        for await (const msg of prompt) {
          void msg;
          yield { type: 'system', subtype: 'init', apiKeySource: 'none' };
          yield answer || { type: 'result', subtype: 'success', is_error: false, result: 'ready', total_cost_usd: 0.0004, num_turns: 1, modelUsage: {} };
        }
      }
      return Object.assign(gen(), { accountInfo: async () => account, close() {} });
    },
  };
}

/** A check runner that runs the real check code in this process against a fake SDK. */
const checkWith = (account) => async (job) => {
  const r = await m.check.runClaudeCheck(job, { sdk: fakeSdk(account), env: {} });
  return m.runner.normalizeResult({ ...r, simulated: false }, { run_id: job.run_id, simulated: false, job });
};
const PLAN = { email: 'owner@example.com', subscriptionType: 'max', tokenSource: 'claude.ai', apiProvider: 'firstParty' };
const NONE = { tokenSource: 'none', apiProvider: 'firstParty' };
const KEY = { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none' };

before(async () => {
  db = await createTestDb();
  m = {
    app: await import('../server/app.js'),
    runs: await import('../server/flow/runs.js'),
    claude: await import('../server/flow/claude.js'),
    check: await import('../server/agents/claude-check.js'),
    runner: await import('../server/agents/runner.js'),
    queue: await import('../server/flow/queue.js'),
    bg: await import('../server/flow/background.js'),
    company: await import('../server/flow/company.js'),
    pool: await import('../server/db/pool.js'),
  };
  fakeRunner = async (j) => {
    jobs.push(j);
    const base = { run_id: j.run_id, simulated: j.simulate === true, text: '', tool_calls: [], api_key_source: 'oauth', usage, ok: true, error: null };
    if (j.purpose === 'chief_brief') {
      return { ...base, structured: { say: 'Here is the brief.', matched_answer: true, goal: 'g', done_looks_like: 'd', limits: 'l', check_in: 'c', access_needed: 'a' } };
    }
    if (j.purpose === 'applicant_review') return { ...base, structured: page(j.input.applicant_id) };
    return { ...base, structured: { draft: 'd', notes: [], sources: [] } };
  };
  m.runs.setRunner(fakeRunner);
  m.claude.setCheckRunner(async (job, opts) => {
    checkCalls++;
    return (nextCheck || checkWith(PLAN))(job, opts);
  });
  m.claude.setLauncher(async (file, args, options) => {
    launches.push({ file, args, options });
    return true;
  });
  server = m.app.createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  origin = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  m.runs.setRunner(null);
  m.claude.setCheckRunner(null);
  m.claude.setLauncher(null);
  await m.bg.settled();
  await new Promise((r) => server.close(r));
  await m.pool.closePools();
  await new Promise((r) => setTimeout(r, 250));
  await db.drop();
});

test('test mode: the switch, locked by .env, effective in State and in jobs', async () => {
  assert.equal((await call('POST', '/api/setup', { name: 'Owner', password: 'correct horse' })).status, 201);
  assert.equal((await call('POST', '/api/chief/name', { name: 'Atlas' })).status, 200);
  let s = await state();
  companyId = s.company.id;
  assert.equal(s.simulate, false);
  assert.deepEqual(
    { state: s.claude.state, test_mode: s.claude.test_mode, locked: s.claude.test_mode_locked, email: s.claude.email },
    { state: 'unknown', test_mode: false, locked: false, email: null });

  // Owner + CSRF, and a boolean.
  assert.equal((await call('POST', '/api/claude/test-mode', { on: true }, { csrf: false })).status, 403);
  assert.equal((await call('POST', '/api/claude/test-mode', { on: 'yes' })).status, 400);

  const on = await call('POST', '/api/claude/test-mode', { on: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.claude.state, 'test_mode');
  s = await state();
  assert.equal(s.simulate, true);
  assert.equal(s.claude.test_mode, true);
  const { rows: [ev] } = await m.pool.query(`select details from event where kind = 'settings.test_mode' order by id desc limit 1`);
  assert.deepEqual(ev.details, { on: true });

  // A run started now is told to fake it.
  assert.equal((await call('POST', '/api/chief/message', { text: 'I read every application myself.' })).status, 202);
  await waitFor(async () => (await state()).stage === 'brief_review', 'brief_review');
  const chiefJob = jobs.find((j) => j.purpose === 'chief_brief');
  assert.equal(chiefJob.simulate, true);
  const { rows: [started] } = await m.pool.query(`select details from event where kind = 'agent.run.started' order by id desc limit 1`);
  assert.equal(started.details.simulated, true);

  // Off: the start-up check was skipped while it was on, so a light check runs in the background.
  const before = checkCalls;
  const off = await call('POST', '/api/claude/test-mode', { on: false });
  assert.equal(off.status, 200);
  await m.bg.settled();
  assert.equal(checkCalls, before + 1);
  s = await state();
  assert.equal(s.simulate, false);
  assert.equal(s.claude.state, 'connected');

  // Forced by .env: locked on, the switch refuses.
  process.env.NIGHTSHIFT_SIMULATE = '1';
  try {
    const locked = await call('POST', '/api/claude/test-mode', { on: false });
    assert.equal(locked.status, 409);
    assert.equal(locked.json.error, 'locked');
    s = await state();
    assert.equal(s.claude.state, 'test_mode');
    assert.equal(s.claude.test_mode_locked, true);
    assert.equal(s.simulate, true);
  } finally {
    process.env.NIGHTSHIFT_SIMULATE = '0';
  }
});

test('checks: mapped, stored, logged and in State', async () => {
  nextCheck = checkWith(PLAN);
  const light = await call('POST', '/api/claude/check', { depth: 'light' });
  assert.equal(light.status, 200);
  assert.equal(light.json.claude.state, 'connected');
  assert.equal(light.json.claude.email, 'owner@example.com');
  assert.equal(light.json.claude.plan, 'max');
  assert.equal(light.json.claude.depth, 'light');
  assert.equal(light.json.check.cost_usd, 0);
  const { rows: [row] } = await m.pool.query('select * from claude_status where company_id = $1', [companyId]);
  assert.equal(row.state, 'connected');
  assert.equal(row.source, 'oauth');

  const full = await call('POST', '/api/claude/check', { depth: 'full' });
  assert.equal(full.status, 200);
  assert.equal(full.json.claude.state, 'connected');
  assert.equal(full.json.claude.depth, 'full');
  assert.equal(full.json.check.cost_usd, 0.0004);
  assert.equal(full.json.check.answered, true);
  const { rows: [ev] } = await m.pool.query(
    `select actor_type, details, cost_usd::float as cost from event where kind = 'claude.checked' order by id desc limit 1`);
  assert.deepEqual(ev.details, { state: 'connected', depth: 'full', source: 'oauth', cost_usd: 0.0004 });
  assert.equal(ev.cost, 0.0004, 'plan credit spent by a full check is on the record');
  assert.equal(ev.actor_type, 'member');

  nextCheck = checkWith(NONE);
  assert.equal((await call('POST', '/api/claude/check', {})).json.claude.state, 'not_signed_in');
  nextCheck = checkWith(KEY);
  const blocked = (await call('POST', '/api/claude/check', {})).json.claude;
  assert.equal(blocked.state, 'blocked');
  assert.equal(blocked.source, 'ANTHROPIC_API_KEY');
  assert.equal(blocked.email, null);

  // The runner gave up (the check itself never answered): an error, with a plain message.
  nextCheck = async (job) => m.runner.normalizeResult({ ok: false, error: { code: 'timeout', message: 'x' } }, { run_id: job.run_id });
  const timedOut = (await call('POST', '/api/claude/check', {})).json.claude;
  assert.equal(timedOut.state, 'error');
  assert.match(timedOut.message, /did not answer within 30 seconds/);

  assert.equal((await call('POST', '/api/claude/check', { depth: 'deep' })).status, 400);
  const last = await state();
  assert.equal(last.claude.state, 'error');
  assert.ok(last.claude.checked_at);
});

test('one check at a time: a second gets 409 busy, State says checking', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  nextCheck = async (job) => {
    await gate;
    return checkWith(PLAN)(job);
  };
  const first = call('POST', '/api/claude/check', { depth: 'light' });
  await waitFor(() => m.claude.checkRunning(companyId), 'the check to start');
  assert.equal((await state()).claude.state, 'checking');
  const second = await call('POST', '/api/claude/check', { depth: 'full' });
  assert.equal(second.status, 409);
  assert.equal(second.json.error, 'busy');
  release();
  assert.equal((await first).status, 200);
  assert.equal((await state()).claude.state, 'connected');
});

test('runs do not start while not signed in or blocked; the queue stops and asks, then resumes', async () => {
  nextCheck = checkWith(NONE);
  assert.equal((await call('POST', '/api/claude/check', {})).json.claude.state, 'not_signed_in');

  const s = await state();
  assert.equal(s.stage, 'brief_review');
  const runsBefore = jobs.length;
  assert.equal((await call('POST', `/api/briefs/${s.brief.id}/confirm`)).status, 200);
  await m.queue.queueIdle(companyId);

  assert.equal(jobs.length, runsBefore, 'no agent process was started');
  const states = (await m.pool.query('select state, count(*)::int as n from task group by state')).rows;
  assert.equal(states.length, 1);
  assert.equal(states[0].state, 'queued');
  const inbox = (await call('GET', '/api/inbox')).json.items.filter((i) => i.state === 'open' && i.kind === 'agent_error');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].body.code, 'auth');
  assert.match(inbox[0].body.message, /Connect/);

  // Signed in now: check, then Retry resumes the queue.
  nextCheck = checkWith(PLAN);
  assert.equal((await call('POST', '/api/claude/check', {})).json.claude.state, 'connected');
  assert.equal((await call('POST', `/api/inbox/${inbox[0].id}/resolve`, { action: 'retry' })).status, 200);
  await m.queue.queueIdle(companyId);
  assert.ok(jobs.length > runsBefore, 'runs went ahead after the check');
  assert.equal(jobs.at(-1).simulate, false);

  // Blocked: refused as api_key_refused, again without a process.
  nextCheck = checkWith(KEY);
  await call('POST', '/api/claude/check', {});
  const company = await m.company.getCompanyById(companyId);
  const { chief } = await m.company.getAgents(companyId);
  const n = jobs.length;
  const r = await m.runs.runAgent({ company, agent: chief, purpose: 'chief_chat', rung: 'none', input: { text: 'hi' }, subject: { type: 'brief', id: s.brief.id } });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'api_key_refused');
  assert.ok(m.runs.STOP_AND_ASK.includes(r.error.code));
  assert.equal(jobs.length, n);

  // In test mode nothing reaches Claude, so the status does not stop the fake run.
  await m.pool.query('update company set test_mode = true where id = $1', [companyId]);
  const sim = await m.runs.runAgent({ company, agent: chief, purpose: 'chief_chat', rung: 'none', input: { text: 'hi' }, subject: { type: 'brief', id: s.brief.id } });
  assert.notEqual(sim.error?.code, 'api_key_refused');
  assert.equal(jobs.length, n + 1);
  assert.equal(jobs.at(-1).simulate, true);
  await m.pool.query('update company set test_mode = false where id = $1', [companyId]);
});

test('Try again works after signing in, without pressing Check; real runs update the chip', async () => {
  const s = await state();
  const company = await m.company.getCompanyById(companyId);
  const { chief } = await m.company.getAgents(companyId);
  const subject = { type: 'brief', id: s.brief.id };
  const ask = () => m.runs.runAgent({ company, agent: chief, purpose: 'chief_chat', rung: 'none', input: { text: 'hi' }, subject });

  // Stored "not connected", then the owner signs in in Claude Code (the next check would say so).
  nextCheck = checkWith(NONE);
  await call('POST', '/api/claude/check', {});
  nextCheck = checkWith(PLAN);
  m.runs.resetRecheckThrottle();
  const checksBefore = checkCalls;
  const n = jobs.length;
  const r = await ask();
  assert.equal(r.status, 'ok', 'the run re-checked and went ahead');
  assert.equal(checkCalls, checksBefore + 1);
  assert.equal(jobs.length, n + 1);
  assert.equal((await state()).claude.state, 'connected');

  // Still not signed in: one recheck, then refused; a second try inside 15 s does not re-check.
  nextCheck = checkWith(NONE);
  await call('POST', '/api/claude/check', {});
  m.runs.resetRecheckThrottle();
  const c2 = checkCalls;
  assert.equal((await ask()).error.code, 'auth');
  assert.equal((await ask()).error.code, 'auth');
  assert.equal(checkCalls, c2 + 1);
  // Try again clears the wait: signing in, then pressing it at once, re-checks and runs.
  nextCheck = checkWith(PLAN);
  m.runs.resetRecheckThrottle(companyId);
  assert.equal((await ask()).status, 'ok');
  assert.equal(checkCalls, c2 + 2);

  // A run that cannot sign in marks the chip "not connected"; one that works marks it "connected".
  nextCheck = checkWith(PLAN);
  await call('POST', '/api/claude/check', {});
  m.runs.setRunner(async (j) => ({ run_id: j.run_id, ok: false, simulated: false, structured: null, text: '', tool_calls: [], api_key_source: null, usage: null, error: { code: 'auth', message: 'x' } }));
  try {
    assert.equal((await ask()).error.code, 'auth');
  } finally {
    m.runs.setRunner(fakeRunner);
  }
  const st = (await state()).claude;
  assert.equal(st.state, 'not_signed_in');
  assert.equal(st.email, null, 'no stale account on a not-connected row');
  assert.equal(st.depth, 'light');
  await m.pool.query(`update claude_status set state = 'unknown' where company_id = $1`, [companyId]);
  assert.equal((await ask()).status, 'ok');
  assert.equal((await state()).claude.state, 'connected');
});

test('connect: the command and steps; Windows opens a console, elsewhere nothing is launched', async () => {
  const res = await call('POST', '/api/claude/connect');
  assert.equal(res.status, 200);
  if (process.platform !== 'win32') {
    assert.equal(res.json.opened, false);
    assert.equal(launches.length, 0, 'nothing is launched off Windows');
  }
  assert.match(res.json.command, /^"[^"]+claude(\.exe)?"$|^claude$/);
  assert.ok(res.json.steps.some((x) => x.includes('/login')));
  assert.ok(res.json.steps.some((x) => x.includes('/exit')));
  assert.ok(res.json.steps.some((x) => /not Anthropic Console/.test(x)));
  const { rows: [ev] } = await m.pool.query(`select details from event where kind = 'claude.connect_opened' order by id desc limit 1`);
  assert.deepEqual(ev.details, { opened: res.json.opened });

  // Windows, simulated: a bundled claude.exe under a folder with spaces.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift test '));
  try {
    const dir = path.join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk-win32-x64');
    fs.mkdirSync(dir, { recursive: true });
    const exe = path.join(dir, 'claude.exe');
    fs.writeFileSync(exe, '');
    launches.length = 0;
    const out = await m.claude.connectClaude({ companyId, memberId: null, platform: 'win32', arch: 'x64', root, pathEnv: '' });
    assert.equal(out.opened, true);
    assert.equal(out.command, `"${exe}"`);
    assert.equal(launches.length, 1);
    const [l] = launches;
    assert.match(l.file, /cmd\.exe$/);
    assert.deepEqual(l.args, ['/c', 'start', '"Claude sign-in"', `"${exe}"`]);
    assert.equal(l.options.shell, false);
    assert.equal(l.options.windowsVerbatimArguments, true);
    assert.equal(l.options.detached, true);
    assert.equal(l.options.windowsHide, false);
    assert.equal(l.options.stdio, 'ignore');
    for (const k of ['DATABASE_URL', 'ADMIN_DATABASE_URL', 'SESSION_SECRET', 'KEYRING_KEY', 'ANTHROPIC_API_KEY']) {
      assert.equal(k in l.options.env, false, `${k} must not reach the sign-in window`);
    }

    // Not found on Windows: nothing launched, the plain command instead.
    launches.length = 0;
    const missing = await m.claude.connectClaude({ companyId, memberId: null, platform: 'win32', arch: 'arm64', root, pathEnv: '' });
    assert.deepEqual([missing.opened, missing.found, missing.command, launches.length], [false, false, 'claude', 0]);
    assert.match(missing.steps[0], /not found/);
    // A path cmd.exe would expand (%) is never handed to it.
    assert.equal(m.claude.windowsLaunchSpec('C:\\a%PATH%\\claude.exe'), null);
    // Linux and macOS: the command only.
    const lin = await m.claude.connectClaude({ companyId, memberId: null, platform: 'linux', arch: 'x64', root, pathEnv: '' });
    assert.equal(lin.opened, false);
    assert.equal(launches.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('no tokens or URLs in anything stored', async () => {
  nextCheck = async (job) => m.runner.normalizeResult({
    ok: true,
    structured: {
      state: 'error', email: null, plan: null, source: 'none',
      message: 'failed at https://api.example.com/v1?key=abc with sk-ant-oat01-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 token=xyz',
    },
  }, { run_id: job.run_id });
  const r = (await call('POST', '/api/claude/check', {})).json.claude;
  assert.equal(r.state, 'error');
  const { rows: statusRows } = await m.pool.query('select * from claude_status');
  const { rows: events } = await m.pool.query(`select kind, details from event where kind like 'claude.%' or kind like 'settings.%'`);
  const blob = JSON.stringify({ statusRows, events });
  assert.doesNotMatch(blob, /https?:\/\/|sk-ant|token=xyz|AbCdEfGhIjKlMnOp/);
});

test('start-up check: in the background, skipped in test mode', async () => {
  const n = checkCalls;
  process.env.NIGHTSHIFT_SIMULATE = '1';
  try {
    await m.claude.startupCheck();
    assert.equal(checkCalls, n, 'no check in test mode');
  } finally {
    process.env.NIGHTSHIFT_SIMULATE = '0';
  }
  nextCheck = checkWith(PLAN);
  await m.claude.startupCheck();
  assert.equal(checkCalls, n + 1);
  const { rows: [ev] } = await m.pool.query(`select actor_type, details from event where kind = 'claude.checked' order by id desc limit 1`);
  assert.equal(ev.actor_type, 'system');
  assert.deepEqual(ev.details, { state: 'connected', depth: 'light', source: 'oauth' });
});
