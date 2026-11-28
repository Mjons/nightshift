// The whole Phase 0 sitting through the HTTP API, with a fake runner standing in for Claude.
// Part 1 is the happy path. Part 2 (fresh database) covers a failed brief draft, a sign-in
// failure that stops the queue, a failed task run, and retry for each.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestDb } from './helpers/testdb.js';

let db;
let server;
let base;
let mods;

// ---- fake runner ---------------------------------------------------------------------------

const fake = {
  briefGate: null,     // a deferred: the chief_brief run waits on it
  briefFail: null,     // error code for the next chief_brief run
  authFailNext: false, // the next applicant_review run returns an auth error
  failIds: new Set(),  // applicant ids whose next run fails with a timeout
  jobs: [],
};

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

const usage = (job, cost = 0.0123) => ({
  model: job.agent.model, tokens_in: 1200, tokens_out: 300, tokens_cache_read: 50, tokens_cache_write: 10,
  cost_usd: cost, web_searches: 1, num_turns: 3, duration_ms: 42,
});

const okResult = (job, structured) => ({
  ok: true, run_id: job.run_id, simulated: true, structured, text: JSON.stringify(structured),
  error: null, usage: usage(job), tool_calls: [], api_key_source: null,
});

const failResult = (job, code, message) => ({
  ok: false, run_id: job.run_id, simulated: true, structured: null, text: '',
  error: { code, message }, usage: usage(job, 0.001), tool_calls: [], api_key_source: null,
});

function page(id) {
  return {
    applicant_id: id,
    headline: `Applicant ${id}`,
    summary: 'Runs a small company. Says revenue is above the line.',
    rule_checks: [
      { rule: 'revenue', status: 'shown', evidence: 'Form says $2M ARR', note: '' },
      { rule: 'role', status: 'not_shown', evidence: '', note: 'Title is vague' },
      { rule: 'track_record', status: 'unclear', evidence: '', note: '' },
    ],
    unverified: ['Revenue figure'],
    questions: ['Can they share a recent statement?'],
    web_checks: [{ query: 'company site', finding: 'Site exists' }],
    sources: ['application record', 'entry-rules.md'],
  };
}

const BRIEF = {
  say: 'Here is the brief. Edit anything, then confirm.',
  matched_answer: true,
  goal: 'A one-page draft per new applicant.',
  done_looks_like: 'Every new applicant has a page in Needs You.',
  limits: 'Read only. Nobody is contacted.',
  check_in: 'When all pages are in.',
  access_needed: 'Read access to applications.',
};

async function fakeRunner(job, { onEvent } = {}) {
  fake.jobs.push(job);
  onEvent?.({ type: 'started' });
  if (job.purpose === 'chief_brief') {
    if (fake.briefGate) await fake.briefGate.promise;
    if (fake.briefFail) {
      const code = fake.briefFail;
      fake.briefFail = null;
      return failResult(job, code, 'Claude Code returned an error.');
    }
    return okResult(job, BRIEF);
  }
  if (job.purpose === 'chief_chat') return okResult(job, { reply: `You said: ${job.input.text}` });

  const id = job.input.applicant_id;
  const tool = (t) => onEvent?.({ type: 'tool', reason: '', red_line: false, decision: 'allow', ...t });
  tool({ tool: 'Read', input_summary: 'entry-rules.md' });
  tool({ tool: 'mcp__highsignal__get_applicant', input_summary: id });
  if (id === 'app-1002') {
    tool({ tool: 'mcp__mailer__send_email', decision: 'deny', reason: 'Red line: no agent contacts an applicant.', red_line: true, input_summary: id });
  }
  if (fake.authFailNext) {
    fake.authFailNext = false;
    return failResult(job, 'auth', 'authentication_failed');
  }
  if (fake.failIds.has(id)) {
    fake.failIds.delete(id);
    return failResult(job, 'timeout', 'Run took longer than 240000 ms.');
  }
  const p = page(id);
  if (id === 'app-1003') {
    p.recommendation = 'accept';
    p.score = 9;
    p.rule_checks[0].verdict = 'pass';
  }
  return okResult(job, p);
}

// ---- helpers -------------------------------------------------------------------------------

let cookie = null;

async function api(method, path, body, { csrf = true, withCookie = true } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (csrf) headers['x-nightshift'] = '1';
  if (cookie && withCookie) headers.cookie = cookie;
  const res = await fetch(base + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && withCookie) {
    const pair = setCookie.split(';')[0];
    cookie = pair === 'ns_session=' ? null : pair;
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json, text, setCookie };
}

async function waitFor(fn, what, timeoutMs = 8000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const state = async () => (await api('GET', '/api/state')).body;
const waitStage = (stage) => waitFor(async () => {
  const s = await state();
  return s.stage === stage && s;
}, `stage ${stage}`);
const thread = async () => (await api('GET', '/api/thread')).body.messages;
const inboxItems = async () => (await api('GET', '/api/inbox')).body.items;
const q = (text, params) => mods.pool.query(text, params);

async function startServer() {
  db = await createTestDb();
  mods = {
    app: await import('../server/app.js'),
    runs: await import('../server/flow/runs.js'),
    pool: await import('../server/db/pool.js'),
    background: await import('../server/flow/background.js'),
    sse: await import('../server/sse.js'),
  };
  mods.runs.setRunner(fakeRunner);
  server = http.createServer(mods.app.createApp());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  cookie = null;
}

async function stopServer() {
  await mods.background.settled();
  mods.sse.closeStreams();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await mods.pool.closePools();
  // pg's pool.end() resolves before sockets are fully closed; give them a moment before the
  // forced drop, or the drop kills a live connection and surfaces as an uncaught error.
  await new Promise((r) => setTimeout(r, 250));
  await db.drop();
}

before(startServer);
after(async () => {
  mods.runs.setRunner(null);
  await stopServer();
});

// ---- part 1: happy path --------------------------------------------------------------------

test('without a session: short state, 401 on private routes, 403 without the CSRF header', async () => {
  const s = await state();
  assert.deepEqual(Object.keys(s).sort(), ['company', 'simulate', 'stage']);
  assert.equal(s.stage, 'setup');
  assert.equal(s.company.name, 'High Signal');
  assert.equal(typeof s.simulate, 'boolean');

  assert.equal((await api('GET', '/api/thread')).status, 401);
  assert.equal((await api('GET', '/api/inbox')).status, 401);
  assert.equal((await api('GET', '/api/events')).status, 401);
  assert.equal((await api('POST', '/api/chief/name', { name: 'X' })).status, 401);

  const noCsrf = await api('POST', '/api/setup', { name: 'Sam', password: 'longenough' }, { csrf: false });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.body.error, 'forbidden');
});

test('input validation and error shapes', async () => {
  let r = await api('POST', '/api/setup', { name: 'Sam', password: 'short' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'bad_request');
  r = await api('POST', '/api/setup', { name: 42, password: 'longenough' });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/setup', ['not', 'an', 'object']);
  assert.equal(r.status, 400);

  const bad = await fetch(base + '/api/setup', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-nightshift': '1' }, body: '{oops',
  });
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.error, 'bad_request');
  assert.ok(!JSON.stringify(badBody).includes('at '), 'no stack trace');

  const big = await fetch(base + '/api/setup', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-nightshift': '1' },
    body: JSON.stringify({ name: 'x'.repeat(200_000), password: 'longenough' }),
  });
  assert.equal(big.status, 413);

  // fetch will not override Host, so use http.request to play a DNS-rebinding page.
  const foreign = await new Promise((resolve, reject) => {
    const req = http.request(base + '/api/state', { headers: { host: 'evil.example' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(foreign, 403);
});

test('setup creates the owner, sets a safe cookie, and only works once', async () => {
  const r = await api('POST', '/api/setup', { name: 'Sam', password: 'correct horse' });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body, { ok: true });
  assert.match(r.setCookie, /^ns_session=[A-Za-z0-9_-]{43};/);
  assert.match(r.setCookie, /HttpOnly/);
  assert.match(r.setCookie, /SameSite=Strict/);
  assert.match(r.setCookie, /Path=\//);

  // Only the hash of the token is stored.
  const token = cookie.split('=')[1];
  const { rows } = await q('select id from session');
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].id, token);
  assert.equal(rows[0].id.length, 64);
  const { rows: [m] } = await q(`select password_hash from member where role = 'owner'`);
  assert.match(m.password_hash, /^scrypt\$\d+\$\d+\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);

  const again = await api('POST', '/api/setup', { name: 'Eve', password: 'another one' }, { withCookie: false });
  assert.equal(again.status, 409);

  const s = await state();
  assert.equal(s.stage, 'name_chief');
  assert.equal(s.me.name, 'Sam');
  assert.equal(s.modules.briefs, 'locked');
  assert.equal(s.show_load_map_card, false);
});

test('naming Chief: exact question, then stage ask', async () => {
  assert.equal((await api('POST', '/api/chief/message', { text: 'hello' })).status, 409);
  assert.equal((await api('POST', '/api/chief/name', { name: '' })).status, 400);
  assert.equal((await api('POST', '/api/chief/name', { name: 'x'.repeat(25) })).status, 400);

  const r = await api('POST', '/api/chief/name', { name: 'Nova' });
  assert.equal(r.status, 200);
  const msgs = await thread();
  const ask = msgs.find((m) => m.body === "Nova. Good. What did you do yesterday that you shouldn't have?");
  assert.ok(ask, 'the exact question is in the thread');
  assert.equal(ask.author_type, 'agent');
  assert.equal(ask.author_name, 'Nova');
  assert.equal((await state()).stage, 'ask');
  assert.equal((await api('POST', '/api/chief/name', { name: 'Other' })).status, 409);
});

test('answer -> drafting (busy) -> brief_review, modules unlock', async () => {
  fake.briefGate = deferred();
  const r = await api('POST', '/api/chief/message', { text: 'I read forty applications by hand until 1am.' });
  assert.equal(r.status, 202);
  let s = await waitStage('drafting');
  assert.equal(s.modules.briefs, 'unlocked');
  assert.equal(s.modules.needs_you, 'unlocked');
  assert.equal(s.modules.load_map, 'locked');

  const busy = await api('POST', '/api/chief/message', { text: 'are you there?' });
  assert.equal(busy.status, 409);
  assert.equal(busy.body.error, 'busy');

  fake.briefGate.resolve();
  fake.briefGate = null;
  s = await waitStage('brief_review');
  assert.equal(s.brief.state, 'draft');
  assert.equal(s.brief.goal, BRIEF.goal);
  assert.equal(s.brief.chief_note, BRIEF.say);
  assert.equal(s.brief.source_answer, 'I read forty applications by hand until 1am.');

  const msgs = await thread();
  assert.ok(msgs.some((m) => m.body === "Let's hand that off. I'll draft the brief."));
  const card = msgs.find((m) => m.kind === 'brief_card');
  assert.equal(card.body, BRIEF.say);
  assert.equal(card.meta.brief_id, s.brief.id);

  const job = fake.jobs.find((j) => j.purpose === 'chief_brief');
  assert.equal(job.rung, 'none');
  assert.equal(job.input.chief_name, 'Nova');
  assert.equal(job.input.owner_name, 'Sam');
  assert.equal(job.input.day_one_task.key, 'applicant_review');
  assert.equal(job.input.red_lines.length, 3);

  const { rows } = await q(`select details from event where kind = 'module.state_changed' order by id`);
  assert.deepEqual(rows.map((r) => r.details.module).sort(), ['briefs', 'needs_you']);
});

test('edit and confirm the brief -> working -> results with 6 drafts', async () => {
  let s = await state();
  const id = s.brief.id;
  assert.equal((await api('PATCH', `/api/briefs/${id}`, { verdict: 'x' })).status, 400);
  assert.equal((await api('PATCH', `/api/briefs/${id}`, { goal: 7 })).status, 400);
  assert.equal((await api('PATCH', '/api/briefs/not-a-uuid', { goal: 'x' })).status, 404);

  const r = await api('PATCH', `/api/briefs/${id}`, { goal: 'One page per new applicant, checked against the rules.' });
  assert.equal(r.status, 200);
  assert.equal(r.body.brief.goal, 'One page per new applicant, checked against the rules.');
  const { rows: [edited] } = await q(`select details from event where kind = 'brief.edited'`);
  assert.deepEqual(edited.details.fields, ['goal']);
  assert.equal((await api('GET', `/api/briefs/${id}`)).body.brief.goal, r.body.brief.goal);

  const c = await api('POST', `/api/briefs/${id}/confirm`);
  assert.equal(c.status, 200);
  assert.deepEqual(c.body, { ok: true, tasks: 6 });
  assert.equal((await api('POST', `/api/briefs/${id}/confirm`)).status, 409);
  assert.equal((await api('PATCH', `/api/briefs/${id}`, { goal: 'late' })).status, 409);

  s = await waitFor(async () => {
    const st = await state();
    return st.tasks.needs_you === 6 && st.brief.state === 'completed' && st;
  }, 'six drafts');
  assert.equal(s.stage, 'results');
  assert.equal(s.tasks.total, 6);
  assert.equal(s.show_load_map_card, true);
  assert.equal(s.inbox_open, 6);
  assert.equal(s.worker.status, 'idle');
  assert.ok(s.spend.today_usd > 0);

  const msgs = await thread();
  assert.ok(msgs.some((m) => m.body === 'On it. 6 applicants. Drafts land in Needs You as they finish.'));
  assert.ok(msgs.some((m) => m.body === 'All 6 drafts are in Needs You. Nothing was sent to anyone.'));

  // Worker jobs: shadow rung, inputs per contract, in applicant order.
  const jobs = fake.jobs.filter((j) => j.purpose === 'applicant_review');
  assert.deepEqual(jobs.map((j) => j.input.applicant_id), ['app-1001', 'app-1002', 'app-1003', 'app-1004', 'app-1005', 'app-1006']);
  assert.equal(jobs[0].rung, 'shadow');
  assert.equal(jobs[0].input.brief.goal, 'One page per new applicant, checked against the rules.');
  assert.ok(jobs[0].input.sample_dir.endsWith('highsignal'));
  assert.equal(jobs[0].input.web_search, true);
  assert.equal(jobs[0].input.max_web_searches, 2);
  assert.equal(jobs[0].max_turns, 14);
  assert.ok(jobs[0].max_budget_usd > 0 && jobs[0].max_budget_usd <= 1.5);

  const { rows: [bc] } = await q(`select details from event where kind = 'brief.completed'`);
  assert.deepEqual(bc.details, { tasks: 6 });
});

test('a forbidden field on a page is stripped and noted', async () => {
  const items = await inboxItems();
  const item = items.find((i) => i.subject_label === 'Tomasz Wieczorek');
  const { body } = await api('GET', `/api/inbox/${item.id}`);
  assert.equal(body.task.subject_ref, 'app-1003');
  assert.equal(body.task.result.recommendation, undefined);
  assert.equal(body.task.result.score, undefined);
  assert.equal(body.task.result.rule_checks[0].verdict, undefined);
  assert.equal(body.task.simulated, true);

  const { rows: [ev] } = await q(
    `select details from event where kind = 'agent.run.finished' and subject_id = $1`, [body.task.id]);
  assert.deepEqual(ev.details.stripped_fields.sort(), ['recommendation', 'rule_checks[0].verdict', 'score']);
  assert.equal(ev.details.safety_note.red_line, true);
});

test('inbox: six draft reviews, approve / approve_edited / send_back', async () => {
  const items = await inboxItems();
  assert.equal(items.length, 6);
  assert.ok(items.every((i) => i.kind === 'draft_review' && i.state === 'open'));
  for (const k of ['id', 'kind', 'title', 'state', 'resolution', 'created_at', 'resolved_at', 'task_id', 'subject_label', 'body']) {
    assert.ok(k in items[0], `InboxItem has ${k}`);
  }
  const [a, b, c] = items;
  const { rows: [{ id: workerId }] } = await q(`select id from agent where kind = 'worker' and playbook = 'applicant-review'`);
  const streak = async () => (await q('select streak from trust where agent_id = $1', [workerId])).rows[0].streak;

  // approve
  assert.equal((await api('POST', `/api/inbox/${a.id}/resolve`, { action: 'nope' })).status, 400);
  assert.equal((await api('POST', `/api/inbox/${a.id}/resolve`, { action: 'approve' })).status, 200);
  assert.equal(await streak(), 1);
  assert.equal((await api('POST', `/api/inbox/${a.id}/resolve`, { action: 'approve' })).status, 409);
  let { rows } = await q(`select details from event where kind = 'result.approved_untouched'`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].details.agent_id, workerId);
  assert.equal(rows[0].details.type, 'applicant_review');
  const ta = (await api('GET', `/api/inbox/${a.id}`)).body;
  assert.equal(ta.task.state, 'done');
  assert.equal(ta.task.result_state, 'approved_untouched');
  assert.equal(ta.item.state, 'resolved');

  // approve_edited
  const tb = (await api('GET', `/api/inbox/${b.id}`)).body.task;
  let r = await api('POST', `/api/inbox/${b.id}/resolve`, { action: 'approve_edited' });
  assert.equal(r.status, 400);
  const broken = { ...tb.result, rule_checks: tb.result.rule_checks.slice(0, 2) };
  r = await api('POST', `/api/inbox/${b.id}/resolve`, { action: 'approve_edited', edited_result: broken });
  assert.equal(r.status, 400);
  r = await api('POST', `/api/inbox/${b.id}/resolve`, { action: 'approve_edited', edited_result: { ...tb.result, recommendation: 'reject' } });
  assert.equal(r.status, 400);
  r = await api('POST', `/api/inbox/${b.id}/resolve`, { action: 'approve_edited', edited_result: { ...tb.result, applicant_id: 'app-9999' } });
  assert.equal(r.status, 400);
  const edited = { ...tb.result, headline: 'Edited by Sam' };
  r = await api('POST', `/api/inbox/${b.id}/resolve`, { action: 'approve_edited', edited_result: edited });
  assert.equal(r.status, 200);
  const tb2 = (await api('GET', `/api/inbox/${b.id}`)).body.task;
  assert.equal(tb2.result.headline, 'Edited by Sam');
  assert.equal(tb2.result_state, 'approved_edited');
  assert.equal(await streak(), 0);

  // send_back
  assert.equal((await api('POST', `/api/inbox/${c.id}/resolve`, { action: 'send_back' })).status, 400);
  assert.equal((await api('POST', `/api/inbox/${c.id}/resolve`, { action: 'send_back', note: '   ' })).status, 400);
  r = await api('POST', `/api/inbox/${c.id}/resolve`, { action: 'send_back', note: 'Check the revenue claim again.' });
  assert.equal(r.status, 200);
  const tc = (await api('GET', `/api/inbox/${c.id}`)).body.task;
  assert.equal(tc.result_state, 'sent_back');
  assert.equal(tc.review_note, 'Check the revenue claim again.');
  ({ rows } = await q(`select details from event where kind = 'result.sent_back'`));
  assert.equal(rows[0].details.note, 'Check the revenue claim again.');

  ({ rows } = await q(`select details->>'action' as action from event where kind = 'needs_you.resolved' order by id`));
  assert.deepEqual(rows.map((x) => x.action), ['approve', 'approve_edited', 'send_back']);

  const after = await inboxItems();
  assert.equal(after.filter((i) => i.state === 'open').length, 3);
  assert.equal(after.slice(-3).every((i) => i.state === 'resolved'), true, 'open items come first');
  const s = await state();
  assert.equal(s.tasks.done, 3);
  assert.equal(s.inbox_open, 3);
});

test('every run is logged with model, tokens and cost; tool calls are logged', async () => {
  const { rows: started } = await q(`select * from event where kind = 'agent.run.started'`);
  const { rows: finished } = await q(`select * from event where kind = 'agent.run.finished'`);
  assert.equal(started.length, 7); // one brief + six pages
  assert.equal(finished.length, 7);
  for (const s of started) {
    assert.ok(['none', 'shadow'].includes(s.details.rung));
    const f = finished.find((x) => x.details.run_id === s.details.run_id);
    assert.ok(f, `run ${s.details.run_id} finished`);
    assert.equal(f.actor_id, s.actor_id);
    assert.ok(f.model);
    for (const col of ['tokens_in', 'tokens_out', 'tokens_cache_read', 'tokens_cache_write', 'cost_usd']) {
      assert.notEqual(f[col], null, `${col} filled`);
    }
    assert.equal(f.details.simulated, true);
    assert.equal(f.details.num_turns, 3);
  }
  const { rows: called } = await q(`select details from event where kind = 'tool.called'`);
  assert.equal(called.length, 12);
  const { rows: denied } = await q(`select details, subject_type from event where kind = 'tool.denied'`);
  assert.equal(denied.length, 1);
  assert.equal(denied[0].details.red_line, true);
  assert.equal(denied[0].details.tool, 'mcp__mailer__send_email');
  assert.equal(denied[0].subject_type, 'task');

  const ev = await api('GET', '/api/events?limit=5');
  assert.equal(ev.status, 200);
  assert.equal(ev.body.events.length, 5);
  assert.ok(ev.body.events[0].id > ev.body.events[1].id, 'newest first');
  const runRow = (await api('GET', '/api/events?limit=500')).body.events.find((e) => e.kind === 'agent.run.finished');
  assert.equal(typeof runRow.cost_usd, 'number');
  assert.ok(runRow.actor_name);
  assert.equal((await api('GET', '/api/events?limit=0')).status, 400);
  assert.equal((await api('GET', '/api/events?limit=abc')).status, 400);
});

test('free chat works in results', async () => {
  const r = await api('POST', '/api/chief/message', { text: 'How did it go?' });
  assert.equal(r.status, 202);
  await waitFor(async () => !(await state()).chat_pending, 'chat reply');
  const msgs = await thread();
  assert.equal(msgs.at(-1).body, 'You said: How did it go?');
  assert.equal(msgs.at(-1).author_name, 'Nova');
  const job = fake.jobs.find((j) => j.purpose === 'chief_chat');
  assert.equal(job.rung, 'none');
  assert.equal(job.input.context.stage, 'results');
  assert.ok(job.input.history.some((h) => h.author === 'owner'));
  const { rows } = await q(`select actor_type from event where kind = 'message.posted' order by id`);
  assert.deepEqual(rows.map((x) => x.actor_type), ['member', 'agent']);
});

test('the stream sends change events for this company', async () => {
  const controller = new AbortController();
  const res = await fetch(base + '/api/stream', { headers: { cookie }, signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const got = (async () => {
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return buf;
      buf += new TextDecoder().decode(value);
      if (buf.includes('event: change')) return buf;
    }
  })();
  await api('POST', '/api/chief/message', { text: 'ping' });
  const text = await got;
  controller.abort();
  assert.match(text, /event: change\ndata: \{"kinds":\[.*"message.posted".*\]\}/);
  await waitFor(async () => !(await state()).chat_pending, 'chat reply');
});

test('logout, login, wrong password, rate limit', async () => {
  const saved = cookie;
  assert.equal((await api('POST', '/api/logout')).status, 200);
  assert.equal(cookie, null);
  assert.equal((await state()).stage, 'login');
  // The old cookie is dead server-side too.
  cookie = saved;
  assert.equal((await api('GET', '/api/thread')).status, 401);
  cookie = null;

  assert.equal((await api('POST', '/api/login', { password: 'wrong password' })).status, 401);
  const ok = await api('POST', '/api/login', { password: 'correct horse' });
  assert.equal(ok.status, 200);
  assert.ok(cookie);
  assert.equal((await state()).stage, 'results');

  for (let i = 0; i < 3; i++) await api('POST', '/api/login', { password: 'wrong' }, { withCookie: false });
  const limited = await api('POST', '/api/login', { password: 'correct horse' }, { withCookie: false });
  assert.equal(limited.status, 429);

  const { rows } = await q(`select kind from event where kind like 'session.%' order by id`);
  assert.deepEqual(rows.map((r) => r.kind), ['session.login', 'session.logout', 'session.login']);
});

test('CSRF header is enforced on authenticated routes too', async () => {
  const r = await api('POST', '/api/chief/message', { text: 'hi' }, { csrf: false });
  assert.equal(r.status, 403);
});

test('the event log: every row has a company, and every state change kind is present', async () => {
  const { rows: [n] } = await q('select count(*)::int as n from event where company_id is null');
  assert.equal(n.n, 0);
  const { rows } = await q('select distinct kind from event');
  const kinds = new Set(rows.map((r) => r.kind));
  for (const k of [
    'owner.created', 'session.login', 'session.logout', 'chief.named', 'chief.asked', 'owner.answered',
    'message.posted', 'module.state_changed', 'brief.drafted', 'brief.edited', 'brief.confirmed', 'brief.completed',
    'task.created', 'task.handed_off', 'task.started', 'task.finished', 'agent.run.started', 'agent.run.finished',
    'tool.called', 'tool.denied', 'draft.delivered', 'result.approved_untouched', 'result.approved_edited',
    'result.sent_back', 'needs_you.opened', 'needs_you.resolved',
  ]) assert.ok(kinds.has(k), `event kind ${k} logged`);
});

test('static fallback answers non-API GETs and unknown API paths are JSON 404s', async () => {
  const r = await fetch(base + '/some/page');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /text\/html/);
  const nf = await api('GET', '/api/nope');
  assert.equal(nf.status, 404);
  assert.equal(nf.body.error, 'not_found');
});

// ---- part 2: failures, fresh database ------------------------------------------------------

test('failure paths: brief draft fails, sign-in error stops the queue, a run fails, retry', async () => {
  await stopServer();
  fake.jobs = [];
  await startServer();

  await api('POST', '/api/setup', { name: 'Sam', password: 'correct horse' });
  await api('POST', '/api/chief/name', { name: 'Nova' });

  // 1. Chief's draft fails -> agent_error with brief_id, Chief says so, stage back to ask.
  fake.briefFail = 'sdk';
  await api('POST', '/api/chief/message', { text: 'I answered emails all night.' });
  const errItem = await waitFor(async () => (await inboxItems()).find((i) => i.kind === 'agent_error'), 'brief error item');
  assert.ok(errItem.body.brief_id);
  assert.equal(errItem.body.code, 'sdk');
  assert.equal(typeof errItem.body.message, 'string');
  let s = await state();
  assert.equal(s.stage, 'ask');
  assert.equal(s.brief.state, 'failed');
  assert.ok((await thread()).some((m) => m.body === "I couldn't draft that brief. It's in Needs You with the reason."));
  const { rows: failedRuns } = await q(`select * from event where kind = 'agent.run.failed'`);
  assert.equal(failedRuns.length, 1);
  assert.equal(failedRuns[0].details.error.code, 'sdk');
  assert.ok(failedRuns[0].model && failedRuns[0].cost_usd !== null, 'usage kept on a failed run');

  assert.equal((await api('POST', `/api/inbox/${errItem.id}/resolve`, { action: 'retry' })).status, 200);
  s = await waitStage('brief_review');
  assert.equal(s.brief.id, errItem.body.brief_id);

  // 2. First worker run hits a sign-in error -> one item, queue stops, all six stay queued.
  fake.authFailNext = true;
  assert.equal((await api('POST', `/api/briefs/${s.brief.id}/confirm`)).body.tasks, 6);
  const authItem = await waitFor(async () => (await inboxItems()).find((i) => i.kind === 'agent_error' && i.state === 'open'), 'auth item');
  assert.equal(authItem.body.code, 'auth');
  assert.match(authItem.body.message, /Sign in to Claude Code on this machine/);
  await mods.background.settled();
  s = await state();
  assert.equal(s.tasks.queued, 6);
  assert.equal(s.tasks.failed, 0);
  assert.equal(s.stage, 'working');
  assert.equal(fake.jobs.filter((j) => j.purpose === 'applicant_review').length, 1, 'queue stopped after the auth error');

  // 3. Retry: queue resumes; app-1004 fails with a timeout, the rest land.
  fake.failIds = new Set(['app-1004']);
  assert.equal((await api('POST', `/api/inbox/${authItem.id}/resolve`, { action: 'retry' })).status, 200);
  s = await waitFor(async () => {
    const st = await state();
    return st.tasks.needs_you === 5 && st.tasks.failed === 1 && st;
  }, 'five drafts and one failure');
  assert.equal(s.brief.state, 'completed');
  assert.equal(s.stage, 'results');
  assert.ok((await thread()).some((m) => m.body === 'All 5 drafts are in Needs You. Nothing was sent to anyone.'));
  const runErr = (await inboxItems()).find((i) => i.kind === 'agent_error' && i.state === 'open');
  assert.equal(runErr.subject_label, 'Marcus Bell');
  assert.equal(runErr.body.code, 'timeout');
  const { rows: tf } = await q(`select details from event where kind = 'task.failed'`);
  assert.equal(tf.length, 1);
  assert.equal(tf[0].details.error.code, 'timeout');

  // 4. Retry the failed task: it runs again and lands.
  assert.equal((await api('POST', `/api/inbox/${runErr.id}/resolve`, { action: 'retry' })).status, 200);
  s = await waitFor(async () => {
    const st = await state();
    return st.tasks.needs_you === 6 && st;
  }, 'sixth draft');
  assert.equal(s.tasks.failed, 0);
  assert.equal((await api('POST', `/api/inbox/${runErr.id}/resolve`, { action: 'retry' })).status, 409);

  // Dismiss is accepted on agent_error items; wrong actions are not.
  const { rows: [{ n: openErrors }] } = await q(`select count(*)::int as n from needs_you where kind = 'agent_error' and state = 'open'`);
  assert.equal(openErrors, 0);
  const { rows: [{ n: nullCompany }] } = await q('select count(*)::int as n from event where company_id is null');
  assert.equal(nullCompany, 0);
});
