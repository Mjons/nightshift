// Phase 1 work (Worker 2a): the daily question, the Load Map, hand-offs, Chief chat with the new
// context and early unlocks, the Roster, and the work slice of State. Runs through the HTTP API
// with a fake runner standing in for Claude, on its own throwaway database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestDb } from './helpers/testdb.js';

let db;
let server;
let base;
let mods;
let company;
let ownerId;

const DAY = 24 * 60 * 60 * 1000;

// ---- fake runner ---------------------------------------------------------------------------

const fake = {
  jobs: [],
  chat: null,        // structured reply for the next chief_chat run
  loadmap: null,     // (job) -> structured LoadMapDraft
  loadmapFail: false,
  briefFail: false,
};

const usage = (job) => ({
  model: job.agent.model, tokens_in: 100, tokens_out: 20, tokens_cache_read: 0, tokens_cache_write: 0,
  cost_usd: 0.001, web_searches: 0, num_turns: 1, duration_ms: 5,
});
const okResult = (job, structured) => ({
  ok: true, run_id: job.run_id, simulated: true, structured, text: JSON.stringify(structured),
  error: null, usage: usage(job), tool_calls: [], api_key_source: null,
});
const failResult = (job, code) => ({
  ok: false, run_id: job.run_id, simulated: true, structured: null, text: '',
  error: { code, message: 'nope' }, usage: usage(job), tool_calls: [], api_key_source: null,
});

const BRIEF = {
  say: 'Here is the brief.', matched_answer: true,
  goal: 'Draft it.', done_looks_like: 'A draft in Needs You.', limits: 'Read only.', check_in: 'When done.', access_needed: 'None.',
};

function page(id) {
  return {
    applicant_id: id, headline: `Applicant ${id}`, summary: 'Facts only.',
    rule_checks: [
      { rule: 'revenue', status: 'shown', evidence: 'x', note: '' },
      { rule: 'role', status: 'unclear', evidence: '', note: '' },
      { rule: 'track_record', status: 'not_shown', evidence: '', note: '' },
    ],
    unverified: [], questions: [], web_checks: [], sources: ['application record'],
  };
}

function defaultLoadMap(job) {
  const t = job.input.text;
  if (/applications/.test(t)) {
    return {
      say: 'Two things.',
      items: [
        { title: 'Read every application', detail: 'By hand, late.', bucket: 'hand_off', reason: 'Drafting is delegable.', type_key: 'applicant_review', type_label: 'applicant reviews' },
        { title: 'Decide who gets in', detail: '', bucket: 'keep', reason: 'Only you decide.', type_key: 'admissions', type_label: 'admissions' },
      ],
    };
  }
  if (/emails/.test(t)) {
    return {
      say: 'Two things.',
      items: [
        { title: 'Reply to member emails', detail: 'Follow-ups after calls.', bucket: 'hand_off', reason: 'Routine.', type_key: 'Member Follow-ups', type_label: 'member follow-ups' },
        { title: 'Set pricing', detail: '', bucket: 'keep', reason: 'Pricing is yours.', type_key: 'pricing', type_label: 'pricing' },
      ],
    };
  }
  return { say: 'One thing.', items: [{ title: `Item from: ${t.slice(0, 40)}`, detail: '', bucket: 'undecided', reason: '', type_key: null, type_label: null }] };
}

async function fakeRunner(job, { onEvent } = {}) {
  fake.jobs.push(job);
  onEvent?.({ type: 'started' });
  if (job.purpose === 'chief_brief') {
    if (fake.briefFail) {
      fake.briefFail = false;
      return failResult(job, 'sdk');
    }
    return okResult(job, BRIEF);
  }
  if (job.purpose === 'chief_chat') {
    const s = fake.chat || { reply: `You said: ${job.input.text}`, unlock_request: null };
    fake.chat = null;
    return okResult(job, s);
  }
  if (job.purpose === 'chief_loadmap') {
    if (fake.loadmapFail) return failResult(job, 'sdk');
    return okResult(job, (fake.loadmap || defaultLoadMap)(job));
  }
  if (job.purpose === 'general_draft') {
    return okResult(job, { title: 'Draft', summary: 'Short.', draft: '[SIMULATED] text', assumptions: [], questions: [], sources: [] });
  }
  return okResult(job, page(job.input.applicant_id));
}

// ---- helpers -------------------------------------------------------------------------------

let cookie = null;

async function api(method, path, body) {
  const headers = { 'x-nightshift': '1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body: json };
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
const thread = async () => (await api('GET', '/api/thread')).body.messages;
const q = (text, params) => mods.pool.query(text, params);
const settled = () => mods.background.settled();
const events = async (kind) => (await q('select * from event where kind = $1 order by id', [kind])).rows;
const jobsOf = (purpose) => fake.jobs.filter((j) => j.purpose === purpose);

before(async () => {
  db = await createTestDb();
  mods = {
    app: await import('../server/app.js'),
    runs: await import('../server/flow/runs.js'),
    pool: await import('../server/db/pool.js'),
    background: await import('../server/flow/background.js'),
    sse: await import('../server/sse.js'),
    clock: await import('../server/clock.js'),
    daily: await import('../server/flow/daily.js'),
    loadmap: await import('../server/flow/loadmap.js'),
    roster: await import('../server/flow/roster.js'),
    chat: await import('../server/flow/chat.js'),
    company: await import('../server/flow/company.js'),
    brief: await import('../server/flow/brief.js'),
  };
  mods.runs.setRunner(fakeRunner);
  server = http.createServer(mods.app.createApp());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  company = await mods.company.getCompany();
});

after(async () => {
  mods.runs.setRunner(null);
  mods.chat.setUnlockOnRequest(null);
  mods.clock.setOffset(0);
  await settled();
  mods.sse.closeStreams();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await mods.pool.closePools();
  await new Promise((r) => setTimeout(r, 250));
  await db.drop();
});

// ---- unit checks ---------------------------------------------------------------------------

test('trimSentences cuts at a sentence boundary', () => {
  const { trimSentences } = mods.chat;
  assert.equal(trimSentences('One. Two! Three? Four.', 3), 'One. Two! Three?');
  assert.equal(trimSentences('One. Two.', 3), 'One. Two.');
  assert.equal(trimSentences('No ending at all', 3), 'No ending at all');
  assert.equal(trimSentences('It costs 3.5 dollars. Next. Then. Gone.', 3), 'It costs 3.5 dollars. Next. Then.');
  assert.equal(trimSentences('"Quoted." Then this. And that. Cut.', 3), '"Quoted." Then this. And that.');
  assert.equal(trimSentences('A.\nB.\nC.\nD.', 2), 'A.\nB.');
});

test('validateLoadMap: lenient fixes, strict on shape', () => {
  const { validateLoadMap } = mods.loadmap;
  assert.equal(validateLoadMap(null).ok, false);
  assert.equal(validateLoadMap({ say: 'x' }).ok, false);
  const items = Array.from({ length: 10 }, (_, i) => ({ title: `T${i}`, bucket: 'hand_off', type_key: 'Member Follow-ups!' }));
  items.unshift({ title: 'x'.repeat(200), bucket: 'maybe' }, { title: '   ' }, 'junk');
  const v = validateLoadMap({ say: 'ok', items });
  assert.equal(v.ok, true);
  assert.equal(v.value.items.length, 8);
  assert.equal(v.value.items[0].title.length, 80);
  assert.equal(v.value.items[0].bucket, 'undecided');
  assert.equal(v.value.items[0].type_key, null);
  assert.equal(v.value.items[1].type_key, 'member_follow_ups');
});

// ---- the sitting ---------------------------------------------------------------------------

test('Phase 0 first: no daily question before a brief exists', async () => {
  assert.equal((await api('POST', '/api/setup', { name: 'Sam', password: 'correct horse' })).status, 201);
  assert.equal((await api('POST', '/api/chief/name', { name: 'Nova' })).status, 200);
  ownerId = (await q(`select id from member where role = 'owner'`)).rows[0].id;
  assert.equal(await mods.daily.askDailyQuestion(company), false, 'no brief yet');

  assert.equal((await api('POST', '/api/chief/message', { text: 'I read forty applications by hand until 1am.' })).status, 202);
  let s = await waitFor(async () => { const st = await state(); return st.stage === 'brief_review' && st; }, 'brief_review');
  const job = jobsOf('chief_brief')[0];
  assert.equal(job.input.task.key, 'applicant_review');
  assert.equal(job.input.task.description, mods.brief.DAY_ONE_TASK.description);
  assert.deepEqual(job.input.day_one_task, job.input.task, 'Phase 0 name kept until the prompt reads task');
  assert.equal(job.input.worker_name, 'Applicant Reader');
  assert.equal(job.input.item, undefined);

  const c = await api('POST', `/api/briefs/${s.brief.id}/confirm`);
  assert.deepEqual(c.body, { ok: true, tasks: 6 });
  s = await waitFor(async () => { const st = await state(); return st.brief.state === 'completed' && st; }, 'completed');
  const { rows: [b] } = await q('select standing, worker_agent_id from brief where id = $1', [s.brief.id]);
  assert.equal(b.standing, true, 'a newly confirmed applicant brief is standing');
  assert.ok(b.worker_agent_id);
  assert.equal(s.day_question_open, false);
  assert.equal(s.load_map, null);
});

test('daily question: at most once per local day, not while unanswered', async () => {
  // Chief asked its first question today, so today is done.
  assert.equal(await mods.daily.askDailyQuestion(company), false);
  mods.clock.setOffset(DAY);
  assert.equal(await mods.daily.askDailyQuestion(company), true);
  assert.equal(await mods.daily.askDailyQuestion(company), false, 'once per day');

  const asked = await events('chief.asked');
  const last = asked.at(-1);
  assert.equal(last.details.daily, true);
  assert.equal(last.details.day, mods.clock.dayKey(company.timezone));
  assert.equal(last.details.question, "What did you do yesterday that you shouldn't have?");
  const msgs = await thread();
  assert.equal(msgs.at(-1).body, "What did you do yesterday that you shouldn't have?");
  assert.equal((await state()).day_question_open, true);
});

test('Load Map routes are 403 locked while locked', async () => {
  for (const [m, p, b] of [
    ['GET', '/api/loadmap'], ['POST', '/api/loadmap/items', { title: 'x' }],
    ['PATCH', '/api/loadmap/items/00000000-0000-0000-0000-000000000000', { bucket: 'keep' }],
    ['POST', '/api/loadmap/items/00000000-0000-0000-0000-000000000000/hand-off'],
  ]) {
    const r = await api(m, p, b);
    assert.equal(r.status, 403, `${m} ${p}`);
    assert.equal(r.body.error, 'locked');
  }
});

test('daily answer with the Load Map locked: logged, noted, nothing mapped', async () => {
  const r = await api('POST', '/api/chief/message', { text: 'I answered member emails for three hours.' });
  assert.equal(r.status, 202);
  await settled();
  const ans = (await events('owner.answered')).at(-1);
  assert.equal(ans.details.daily, true);
  assert.equal(ans.details.day, mods.clock.dayKey(company.timezone));
  assert.equal(ans.details.text, 'I answered member emails for three hours.');
  const msgs = await thread();
  assert.equal(msgs.at(-1).body, "Noted. I'm keeping a list.");
  assert.equal(jobsOf('chief_loadmap').length, 0);
  assert.equal((await state()).day_question_open, false);
});

test('free chat when no daily question is open: new context, reply trimmed', async () => {
  fake.chat = { reply: 'One. Two. Three. Four. Five.', unlock_request: null };
  assert.equal((await api('POST', '/api/chief/message', { text: 'Thanks, that helps.' })).status, 202);
  await settled();
  const job = jobsOf('chief_chat').at(-1);
  assert.equal(job.input.text, 'Thanks, that helps.');
  assert.equal(job.input.max_sentences, 3, 'not a question: the short cap');
  const ctx = job.input.context;
  assert.equal(ctx.day, 2);
  assert.equal(ctx.modules.load_map, 'locked');
  assert.equal(ctx.open_offer, null);
  assert.equal(ctx.standing, true);
  assert.equal(ctx.load_map_counts, null);
  assert.equal(ctx.stage, 'results');
  assert.equal(ctx.daily_question_open, false);
  const msgs = await thread();
  assert.equal(msgs.at(-1).body, 'One. Two. Three.');
  assert.equal(msgs.at(-1).author_type, 'agent');
});

test('a question gets the longer cap, the guide framework and the owner\'s situation', async () => {
  const ten = Array.from({ length: 10 }, (_, i) => `S${i + 1}.`).join(' ');
  fake.chat = { reply: ten, unlock_request: null };
  assert.equal((await api('POST', '/api/chief/message', { text: 'How do I get the Trust Ladder?' })).status, 202);
  await settled();
  const job = jobsOf('chief_chat').at(-1);
  const cap = mods.chat.replyCap('How do I get the Trust Ladder?');
  assert.equal(cap, 8);
  assert.equal(job.input.max_sentences, cap);
  assert.equal((await thread()).at(-1).body, 'S1. S2. S3. S4. S5. S6. S7. S8.');
  assert.ok(job.input.framework.unlocks.some((u) => u.title === 'Trust Ladder' && /five results in a row/.test(u.hint)));
  const ctx = job.input.context;
  assert.ok(Array.isArray(ctx.needs_you));
  for (const i of ctx.needs_you) assert.ok(i.kind && typeof i.title === 'string');
  assert.ok(ctx.agents.some((a) => a.role === 'chief' && a.name === 'Nova'));
  assert.ok(ctx.agents.some((a) => a.role === 'worker' && a.rung === 'shadow'));
  assert.equal(typeof ctx.progress.briefs_done, 'number');
  assert.ok(ctx.progress.active_days >= 1);
  assert.equal(typeof ctx.spend.today_usd, 'number');
  assert.equal(typeof ctx.spend.cap_usd, 'number');
  assert.ok(ctx.recent.length > 0 && ctx.recent.length <= 10);
  assert.ok(ctx.recent.every((e) => typeof e.what === 'string' && /ago$/.test(e.when)));
  // Brief events name their brief, and the briefs list matches the table (not discarded, newest first).
  assert.ok(ctx.recent.filter((e) => e.what.startsWith('Brief')).every((e) => typeof e.about === 'string' && e.about.length > 0));
  assert.ok(Array.isArray(ctx.briefs) && ctx.briefs.length >= 1 && ctx.briefs.length <= 5);
  for (const b of ctx.briefs) assert.ok(typeof b.goal === 'string' && b.state !== 'discarded' && /ago$/.test(b.when));
  assert.equal(ctx.briefs[0].goal, ctx.brief_goal);
});

test('Chief searches only when the company switch and config allow it; the switch is in the companies list', async () => {
  const before = (await api('GET', '/api/companies')).body.companies.find((c) => c.current);
  assert.equal(typeof before.web_search, 'boolean');

  assert.equal((await api('PATCH', '/api/company', { web_search: true })).status, 200);
  await api('POST', '/api/chief/message', { text: 'What do youth leagues usually charge?' });
  await settled();
  let job = jobsOf('chief_chat').at(-1);
  assert.equal(job.input.web_search, true);
  assert.equal(job.input.company_web_search, true);
  assert.equal(job.input.max_web_searches, mods.chat.chiefSearch({ web_search: true }).max);
  assert.ok(job.input.max_web_searches > 0);
  assert.equal(job.max_turns, 6);

  assert.equal((await api('PATCH', '/api/company', { web_search: false })).status, 200);
  assert.equal((await api('GET', '/api/companies')).body.companies.find((c) => c.current).web_search, false);
  await api('POST', '/api/chief/message', { text: 'Can you look that up?' });
  await settled();
  job = jobsOf('chief_chat').at(-1);
  assert.equal(job.input.web_search, false);
  assert.equal(job.input.company_web_search, false);
  assert.equal(job.input.max_web_searches, 0);
  assert.equal(job.max_turns, 2);
  const ev = (await events('company.updated')).at(-1);
  assert.deepEqual(ev.details.fields, ['web_search']);

  assert.equal(mods.chat.chiefSearch(null).on, false);
  await api('PATCH', '/api/company', { web_search: before.web_search });
});

test('question rules: ends in "?" routes, question words lengthen the cap', () => {
  const { endsWithQuestion, isQuestion, replyCap } = mods.chat;
  assert.equal(endsWithQuestion('What now?'), true);
  assert.equal(endsWithQuestion('Is it "done?"  '), true);
  assert.equal(endsWithQuestion('How do I approve'), false);
  assert.equal(endsWithQuestion('I read emails. Why? Because.'), false);
  assert.equal(isQuestion('How do I approve'), true);
  assert.equal(isQuestion('help me understand the map'), true);
  assert.equal(isQuestion('I answered emails all night.'), false);
  assert.equal(isQuestion('Whatever happened, I did invoices.'), false, 'a word that starts with a question word is not one');
  assert.equal(replyCap('I answered emails.'), 3);
  assert.equal(replyCap('Why is the Roster locked?'), 8);
});

test('an unlock that rolls back fills nothing', async () => {
  await assert.rejects(mods.pool.tx(async (client) => {
    await mods.loadmap.onLoadMapUnlocked(client, { company, memberId: ownerId });
    throw new Error('roll back');
  }), /roll back/);
  await settled();
  assert.equal(jobsOf('chief_loadmap').length, 0);
});

test('chat unlock_request goes to the engine; the Load Map backfills from earlier answers', async () => {
  const calls = [];
  mods.chat.setUnlockOnRequest(async (client, args) => {
    calls.push(args);
    if (args.module !== 'load_map') return false;
    // Stand-in for the guide engine: unlock, then run the module's accept effect.
    await client.query(`update module_state set status = 'unlocked', unlocked_at = $2 where company_id = $1 and module = 'load_map'`,
      [args.company.id, mods.clock.now()]);
    await mods.loadmap.onLoadMapUnlocked(client, { company: args.company, memberId: args.memberId });
    return true;
  });

  // Not a module: ignored, the engine is not called.
  fake.chat = { reply: 'Sure.', unlock_request: 'everything' };
  await api('POST', '/api/chief/message', { text: 'Unlock everything' });
  await settled();
  assert.equal(calls.length, 0);

  fake.chat = { reply: 'Opening your Load Map.', unlock_request: 'load_map' };
  await api('POST', '/api/chief/message', { text: 'Show me the load map' });
  await settled();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].module, 'load_map');
  assert.equal(calls[0].memberId, ownerId);
  assert.equal(calls[0].company.id, company.id);
  assert.equal((await thread()).at(-1).body, 'Opening your Load Map.');

  // Backfill: one chief_loadmap run per earlier answer (Phase 0's and the daily one), in order.
  const runs = jobsOf('chief_loadmap');
  assert.equal(runs.length, 2);
  assert.match(runs[0].input.text, /applications/);
  assert.match(runs[1].input.text, /emails/);
  assert.equal(runs[0].rung, 'none');
  assert.deepEqual(runs[0].input.existing, []);
  assert.equal(runs[1].input.existing.length, 2, 'the second run sees the first run\'s items');
  assert.ok(runs[0].input.task_types.some((t) => t.key === 'applicant_review'));
  assert.equal(runs[0].input.chief_name, 'Nova');

  const { rows: items } = await q('select * from load_item order by created_at');
  assert.equal(items.length, 4);
  const read = items.find((i) => i.title === 'Read every application');
  const phase0Brief = (await q(`select id from brief where load_item_id is null`)).rows[0].id;
  assert.equal(read.state, 'handed_off');
  assert.equal(read.brief_id, phase0Brief);
  const emails = items.find((i) => i.title === 'Reply to member emails');
  assert.equal(emails.state, 'open');
  assert.equal(emails.bucket, 'hand_off');
  assert.equal(emails.type_key, 'member_follow_ups');
  assert.equal(emails.source, 'answer');
  const answers = await events('owner.answered');
  assert.equal(String(emails.source_event_id), String(answers[1].id));
  assert.ok(items.every((i) => i.created_at && i.updated_at));

  const added = await events('loadmap.item_added');
  assert.equal(added.length, 4);
  assert.ok(added.every((e) => e.actor_type === 'agent' && e.details.source === 'answer'));

  const s = await state();
  assert.equal(s.load_map.items.length, 4);
  assert.deepEqual(s.load_map.counts, { keep: 2, hand_off: 1, undecided: 0, handed_off: 1 });
});

test('chat context carries Load Map counts once unlocked', async () => {
  await api('POST', '/api/chief/message', { text: 'How is my map?' });
  await settled();
  const ctx = jobsOf('chief_chat').at(-1).input.context;
  assert.equal(ctx.modules.load_map, 'unlocked');
  assert.deepEqual(ctx.load_map_counts, { keep: 2, hand_off: 1, undecided: 0, handed_off: 1 });
});

let ownItemId;

test('Load Map API: add, move, edit, drop, hand-off guards, all logged', async () => {
  let r = await api('GET', '/api/loadmap');
  assert.equal(r.status, 200);
  assert.equal(r.body.items.length, 4);

  assert.equal((await api('POST', '/api/loadmap/items', {})).status, 400);
  assert.equal((await api('POST', '/api/loadmap/items', { title: 'x'.repeat(81) })).status, 400);
  r = await api('POST', '/api/loadmap/items', { title: 'Book the venue', detail: 'For the June dinner.' });
  assert.equal(r.status, 201);
  const item = r.body.item;
  ownItemId = item.id;
  assert.equal(item.bucket, 'undecided');
  assert.equal(item.source, 'owner');
  assert.equal(item.state, 'open');
  let ev = (await events('loadmap.item_added')).at(-1);
  assert.equal(ev.actor_type, 'member');
  assert.deepEqual(ev.details, { title: 'Book the venue', bucket: 'undecided', source: 'owner' });

  // Hand-off needs bucket hand_off.
  r = await api('POST', `/api/loadmap/items/${item.id}/hand-off`);
  assert.equal(r.status, 409);

  assert.equal((await api('PATCH', `/api/loadmap/items/${item.id}`, { bucket: 'later' })).status, 400);
  assert.equal((await api('PATCH', `/api/loadmap/items/${item.id}`, { state: 'done' })).status, 400);
  assert.equal((await api('PATCH', `/api/loadmap/items/${item.id}`, { owner: 'x' })).status, 400);
  assert.equal((await api('PATCH', `/api/loadmap/items/${item.id}`, {})).status, 400);
  assert.equal((await api('PATCH', '/api/loadmap/items/not-a-uuid', { bucket: 'keep' })).status, 404);

  r = await api('PATCH', `/api/loadmap/items/${item.id}`, { bucket: 'hand_off' });
  assert.equal(r.status, 200);
  assert.equal(r.body.item.bucket, 'hand_off');
  ev = (await events('loadmap.item_moved')).at(-1);
  assert.deepEqual(ev.details, { from: 'undecided', to: 'hand_off' });
  assert.equal(ev.subject_id, item.id);

  r = await api('PATCH', `/api/loadmap/items/${item.id}`, { title: 'Book the June venue' });
  assert.equal(r.body.item.title, 'Book the June venue');
  assert.deepEqual((await events('loadmap.item_edited')).at(-1).details, { fields: ['title'] });

  // A handed-off item cannot be handed off again or moved.
  const read = (await q(`select id from load_item where title = 'Read every application'`)).rows[0].id;
  assert.equal((await api('POST', `/api/loadmap/items/${read}/hand-off`)).status, 409);
  assert.equal((await api('PATCH', `/api/loadmap/items/${read}`, { bucket: 'keep' })).status, 409);

  // Drop one of Chief's items.
  const pricing = (await q(`select id from load_item where title = 'Set pricing'`)).rows[0].id;
  r = await api('PATCH', `/api/loadmap/items/${pricing}`, { state: 'dropped' });
  assert.equal(r.status, 200);
  assert.equal(r.body.item.state, 'dropped');
  assert.equal((await events('loadmap.item_dropped')).length, 1);
  assert.equal((await api('PATCH', `/api/loadmap/items/${pricing}`, { bucket: 'keep' })).status, 409);
  r = await api('GET', '/api/loadmap');
  assert.ok(!r.body.items.some((i) => i.id === pricing), 'dropped items leave the map');
});

test('hand-off: a drafting brief, Chief drafts it, confirm makes exactly one task', async () => {
  const item = (await q(`select * from load_item where title = 'Reply to member emails'`)).rows[0];
  const drafter = (await q(`select * from agent where playbook = 'general-draft' and not specialist`)).rows[0];
  const before = jobsOf('chief_brief').length;

  const r = await api('POST', `/api/loadmap/items/${item.id}/hand-off`);
  assert.equal(r.status, 200);
  const briefId = r.body.brief_id;
  assert.ok(briefId);

  // While that brief waits for confirmation, a second hand-off waits too.
  const busy = await api('POST', `/api/loadmap/items/${ownItemId}/hand-off`);
  assert.equal(busy.status, 409);

  const s = await waitFor(async () => { const st = await state(); return st.stage === 'brief_review' && st; }, 'brief_review');
  assert.equal(s.brief.id, briefId);
  const { rows: [brief] } = await q('select * from brief where id = $1', [briefId]);
  assert.equal(brief.load_item_id, item.id);
  assert.equal(brief.worker_agent_id, drafter.id);
  assert.equal(brief.standing, false);
  assert.equal(brief.source_answer, 'Reply to member emails\n\nFollow-ups after calls.');
  const { rows: [tt] } = await q('select * from task_type where id = $1', [brief.task_type_id]);
  assert.equal(tt.key, 'member_follow_ups');
  assert.equal(tt.label, 'member follow-ups');
  assert.equal(tt.playbook, 'general-draft');
  const { rows: trust } = await q('select rung from trust where agent_id = $1 and task_type_id = $2', [drafter.id, tt.id]);
  assert.equal(trust[0].rung, 'shadow');

  const { rows: [after] } = await q('select state, brief_id from load_item where id = $1', [item.id]);
  assert.equal(after.state, 'handed_off');
  assert.equal(after.brief_id, briefId);
  const hev = (await events('loadmap.item_handed_off')).at(-1);
  assert.deepEqual(hev.details, { brief_id: briefId, type: 'member_follow_ups' });
  assert.equal(hev.actor_type, 'member');

  const job = jobsOf('chief_brief')[before];
  assert.equal(job.input.task.key, 'member_follow_ups');
  assert.equal(job.input.task.label, 'member follow-ups');
  assert.deepEqual(job.input.item, { title: 'Reply to member emails', detail: 'Follow-ups after calls.' });
  assert.equal(job.input.worker_name, 'Drafter');

  // Edit then confirm through the Phase 0 endpoints.
  assert.equal((await api('PATCH', `/api/briefs/${briefId}`, { goal: 'Draft the follow-ups.' })).status, 200);
  const handedBefore = (await events('task.handed_off')).length;
  const c = await api('POST', `/api/briefs/${briefId}/confirm`);
  assert.equal(c.status, 200);
  assert.deepEqual(c.body, { ok: true, tasks: 1 });
  const { rows: tasks } = await q('select * from task where brief_id = $1', [briefId]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].subject_ref, item.id);
  assert.equal(tasks[0].subject_label, 'Reply to member emails');
  assert.equal(tasks[0].owner_agent_id, drafter.id);
  assert.equal(tasks[0].task_type_id, tt.id);
  const handed = (await events('task.handed_off')).slice(handedBefore);
  assert.equal(handed.length, 1);
  assert.deepEqual(handed[0].details, { type: 'member_follow_ups', agent_id: drafter.id });
  assert.ok((await thread()).some((m) => m.body === 'On it. Drafter has it. The draft lands in Needs You.'));
  await settled();
});

test('a failed hand-off brief can be retried while older briefs keep running', async () => {
  fake.briefFail = true;
  const r = await api('POST', `/api/loadmap/items/${ownItemId}/hand-off`);
  assert.equal(r.status, 200);
  const err = await waitFor(async () => (await api('GET', '/api/inbox')).body.items
    .find((i) => i.kind === 'agent_error' && i.state === 'open' && i.body.brief_id === r.body.brief_id), 'brief error');
  const { rows: [tt] } = await q('select t.key from brief b join task_type t on t.id = b.task_type_id where b.id = $1', [r.body.brief_id]);
  assert.equal(tt.key, 'general', 'an item with no type goes to general drafting');
  assert.equal((await api('POST', `/api/inbox/${err.id}/resolve`, { action: 'retry' })).status, 200);
  const s = await waitFor(async () => { const st = await state(); return st.stage === 'brief_review' && st; }, 'redrafted');
  assert.equal(s.brief.id, r.body.brief_id);
  assert.deepEqual((await api('POST', `/api/briefs/${s.brief.id}/confirm`)).body, { ok: true, tasks: 1 });
  await settled();
});

test('daily answer with the Load Map unlocked: Chief maps it and counts', async () => {
  mods.clock.setOffset(2 * DAY);
  assert.equal(await mods.daily.askDailyQuestion(company), true);
  fake.loadmap = () => ({
    say: 'One new.',
    items: [
      { title: 'Chase late invoices', detail: '', bucket: 'hand_off', reason: '', type_key: 'invoice_chasing', type_label: 'invoice chasers' },
      { title: 'Reply to member emails', detail: '', bucket: 'hand_off', reason: 'repeat', type_key: 'member_follow_ups', type_label: 'member follow-ups' },
    ],
  });
  assert.equal((await api('POST', '/api/chief/message', { text: 'I chased invoices.' })).status, 202);
  await settled();
  fake.loadmap = null;
  const job = jobsOf('chief_loadmap').at(-1);
  assert.equal(job.input.text, 'I chased invoices.');
  assert.ok(job.input.existing.some((e) => e.title === 'Reply to member emails' && e.state === 'handed_off'));
  const msgs = await thread();
  assert.equal(msgs.at(-1).body, 'Got it. 1 new on your Load Map.');
  const { rows } = await q(`select * from load_item where title = 'Chase late invoices'`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'answer');
  const ans = (await events('owner.answered')).at(-1);
  assert.equal(String(rows[0].source_event_id), String(ans.id));

  // A failed mapping run says so plainly and keeps the answer.
  mods.clock.setOffset(3 * DAY);
  assert.equal(await mods.daily.askDailyQuestion(company), true);
  fake.loadmapFail = true;
  await api('POST', '/api/chief/message', { text: 'More emails.' });
  await settled();
  fake.loadmapFail = false;
  const last = (await thread()).at(-1);
  assert.equal(last.kind, 'notice');
  assert.equal(last.body, "I couldn't add that to your Load Map just now. Your answer is saved.");
  assert.equal((await state()).chat_pending, false);
});

test('roster: names are checked, a new type gets a specialist with copied trust', async () => {
  const drafter = (await q(`select * from agent where playbook = 'general-draft' and not specialist`)).rows[0];
  const tt = (await q(`select * from task_type where key = 'member_follow_ups'`)).rows[0];
  const brief = (await q(`select * from brief where task_type_id = $1`, [tt.id])).rows[0];
  await q(`update trust set rung = 'copilot', streak = 2 where agent_id = $1 and task_type_id = $2`, [drafter.id, tt.id]);
  // A queued task of that type that has not started yet.
  const { rows: [queued] } = await q(
    `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label, state)
     values ($1, $2, $3, $4, 'x', 'Queued one', 'queued') returning id`, [company.id, brief.id, tt.id, drafter.id]);

  const offer = { subject: { type: 'member_follow_ups', agent_id: drafter.id, count: 5 } };
  const attempt = (name) => mods.pool.tx((client) => mods.roster.createSpecialist(client, { company, offer, tweak: { name }, memberId: ownerId }));
  for (const bad of ['', '   ', 'x'.repeat(25), 'drafter', 'NOVA', 'two\nlines', undefined]) {
    await assert.rejects(attempt(bad), (err) => err.status === 400, `name ${JSON.stringify(bad)} refused`);
  }
  assert.equal((await q(`select count(*)::int as n from agent where specialist`)).rows[0].n, 0, 'nothing changed');

  const out = await attempt('  Mira  ');
  assert.equal(out.name, 'Mira');
  const { rows: [mira] } = await q('select * from agent where id = $1', [out.agent_id]);
  assert.equal(mira.name, 'Mira');
  assert.equal(mira.kind, 'worker');
  assert.equal(mira.playbook, 'general-draft');
  assert.equal(mira.specialist, true);
  assert.equal(mira.task_type_id, tt.id);
  const { rows: [t] } = await q('select rung, streak from trust where agent_id = $1 and task_type_id = $2', [mira.id, tt.id]);
  assert.deepEqual(t, { rung: 'copilot', streak: 2 });
  assert.equal((await q('select specialist_agent_id from task_type where id = $1', [tt.id])).rows[0].specialist_agent_id, mira.id);
  assert.equal((await q('select owner_agent_id from task where id = $1', [queued.id])).rows[0].owner_agent_id, mira.id);
  const ev = (await events('agent.created')).at(-1);
  assert.deepEqual(ev.details, { name: 'Mira', type: 'member_follow_ups', specialist: true, from_agent_id: drafter.id });
  assert.equal(ev.actor_type, 'member');
  await q(`update task set state = 'failed' where id = $1`, [queued.id]);

  // Same type again: already has a specialist.
  await assert.rejects(attempt('Other'), (err) => err.status === 400);
});

test('roster: for applicant review the Applicant Reader becomes the specialist', async () => {
  const offer = { subject: { type: 'applicant_review', count: 6 } };
  const reader = (await q(`select * from agent where playbook = 'applicant-review'`)).rows[0];
  await assert.rejects(
    mods.pool.tx((client) => mods.roster.createSpecialist(client, { company, offer, tweak: { name: 'mira' }, memberId: ownerId })),
    (err) => err.status === 400, 'taken by the other specialist');
  // Keeping its own name (any case) is fine.
  const out = await mods.pool.tx((client) => mods.roster.createSpecialist(client, { company, offer, tweak: { name: 'Rae' }, memberId: ownerId }));
  assert.equal(out.agent_id, reader.id);
  const { rows: [a] } = await q('select * from agent where id = $1', [reader.id]);
  assert.equal(a.name, 'Rae');
  assert.equal(a.specialist, true);
  const { rows: [tt] } = await q(`select * from task_type where key = 'applicant_review'`);
  assert.equal(a.task_type_id, tt.id);
  assert.equal(tt.specialist_agent_id, reader.id);
  const ev = (await events('agent.renamed')).at(-1);
  assert.deepEqual(ev.details, { from: 'Applicant Reader', to: 'Rae' });
  assert.equal((await q(`select count(*)::int as n from agent where kind = 'worker'`)).rows[0].n, 3, 'no new agent');
});

test('workState: day question, Load Map, every worker with rungs', async () => {
  const s = await state();
  assert.equal(typeof s.day_question_open, 'boolean');
  assert.deepEqual(Object.keys(s.load_map).sort(), ['counts', 'items']);
  assert.deepEqual(Object.keys(s.load_map.counts).sort(), ['hand_off', 'handed_off', 'keep', 'undecided']);
  for (const k of ['id', 'title', 'detail', 'bucket', 'reason', 'type_key', 'type_label', 'source', 'state', 'brief_id', 'created_at', 'updated_at']) {
    assert.ok(k in s.load_map.items[0], `item has ${k}`);
  }
  const names = s.agents.map((a) => a.name);
  assert.deepEqual(names.sort(), ['Drafter', 'Mira', 'Rae']);
  assert.ok(!names.includes('Nova'), 'Chief is not a worker');
  const rae = s.agents.find((a) => a.name === 'Rae');
  assert.deepEqual(Object.keys(rae).sort(), ['custom', 'id', 'name', 'rungs', 'specialist', 'status', 'tasks_done', 'type']);
  assert.equal(rae.specialist, true);
  assert.equal(rae.custom, false);
  // Phase 1.9: the High Signal sample never makes its own agents, even with the Roster open.
  assert.equal(s.can_make_agent, false);
  assert.deepEqual(rae.type, { key: 'applicant_review', label: 'Applicant review' });
  assert.deepEqual(rae.rungs, [{ type_key: 'applicant_review', type_label: 'Applicant review', rung: 'shadow', streak: 0 }]);
  const drafter = s.agents.find((a) => a.name === 'Drafter');
  assert.equal(drafter.specialist, false);
  assert.equal(drafter.type, null);
  assert.deepEqual(drafter.rungs.map((r) => r.type_key).sort(), ['general', 'member_follow_ups']);
  const mira = s.agents.find((a) => a.name === 'Mira');
  assert.deepEqual(mira.rungs, [{ type_key: 'member_follow_ups', type_label: 'member follow-ups', rung: 'copilot', streak: 2 }]);

  const r = await api('GET', '/api/agents');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.agents, s.agents);
});

test('the work events all carry a company', async () => {
  const { rows: [n] } = await q('select count(*)::int as n from event where company_id is null');
  assert.equal(n.n, 0);
  const { rows } = await q(`select distinct kind from event where kind like 'loadmap.%' or kind like 'agent.%'`);
  const kinds = new Set(rows.map((r) => r.kind));
  for (const k of ['loadmap.item_added', 'loadmap.item_moved', 'loadmap.item_dropped', 'loadmap.item_handed_off', 'agent.created', 'agent.renamed']) {
    assert.ok(kinds.has(k), k);
  }
});

test('a question while the daily question is open is answered, and the daily question stays open', async () => {
  mods.clock.setOffset(4 * DAY);
  assert.equal(await mods.daily.askDailyQuestion(company), true);
  const answersBefore = (await events('owner.answered')).length;
  const loadmapBefore = jobsOf('chief_loadmap').length;
  assert.equal((await api('POST', '/api/chief/message', { text: 'How do I approve a draft?' })).status, 202);
  await settled();
  const job = jobsOf('chief_chat').at(-1);
  assert.equal(job.input.text, 'How do I approve a draft?');
  assert.equal(job.input.context.daily_question_open, true);
  assert.equal((await events('owner.answered')).length, answersBefore, 'not filed as the daily answer');
  assert.equal(jobsOf('chief_loadmap').length, loadmapBefore);
  assert.equal((await state()).day_question_open, true);
  assert.equal((await thread()).at(-1).body, 'You said: How do I approve a draft?');

  // The next plain message is the daily answer.
  assert.equal((await api('POST', '/api/chief/message', { text: 'I sorted invoices by hand.' })).status, 202);
  await settled();
  assert.equal((await events('owner.answered')).length, answersBefore + 1);
  assert.equal((await state()).day_question_open, false);
});

// ---- starters: common kinds of work from the catalog (config/starters) -------------------------

test('starters: Chief is given the catalog, and the same work lands on one key with the catalog label', async () => {
  mods.clock.setOffset(5 * DAY);
  assert.equal(await mods.daily.askDailyQuestion(company), true);
  // Two wordings of the same work, and the model's own labels for them, plus one thing the
  // catalog does not cover.
  fake.loadmap = () => ({
    say: 'Three.',
    items: [
      { title: 'Chase parents for fees', detail: '', bucket: 'hand_off', reason: '', type_key: 'money_owed', type_label: 'Fee Chasing' },
      { title: 'Collect spring camp fees', detail: '', bucket: 'hand_off', reason: '', type_key: 'Money Owed', type_label: 'camp fees' },
      { title: 'Tidy the kit room', detail: '', bucket: 'hand_off', reason: '', type_key: 'kit_room', type_label: 'kit room' },
    ],
  });
  const addedBefore = (await events('loadmap.item_added')).length;
  assert.equal((await api('POST', '/api/chief/message', { text: 'I chased parents for fees and the spring camp money.' })).status, 202);
  await settled();
  fake.loadmap = null;

  const job = jobsOf('chief_loadmap').at(-1);
  const money = job.input.starters.find((s) => s.key === 'money_owed');
  assert.deepEqual(Object.keys(money), ['key', 'label', 'about', 'words']);
  assert.equal(money.label, 'payment reminder');
  assert.ok(money.words.includes('unpaid'));
  const have = new Set(job.input.task_types.map((t) => t.key));
  assert.ok(job.input.starters.length >= 12);
  assert.ok(job.input.starters.every((s) => !have.has(s.key)), 'a kind the company already has is not listed twice');

  const { rows: items } = await q(
    `select title, type_key, type_label from load_item where title = any($1) order by created_at`,
    [['Chase parents for fees', 'Collect spring camp fees', 'Tidy the kit room']]);
  assert.deepEqual(items, [
    { title: 'Chase parents for fees', type_key: 'money_owed', type_label: 'payment reminder' },
    { title: 'Collect spring camp fees', type_key: 'money_owed', type_label: 'payment reminder' },
    { title: 'Tidy the kit room', type_key: 'kit_room', type_label: 'kit room' },
  ]);
  const added = (await events('loadmap.item_added')).slice(addedBefore);
  assert.deepEqual(added.map((e) => e.details.starter ?? null), ['money_owed', 'money_owed', null]);
});

test('starters: a kind of work from the catalog records its starter, and an older kind is linked on next use', async () => {
  const item = (await q(`select * from load_item where title = 'Chase parents for fees'`)).rows[0];
  const r = await api('POST', `/api/loadmap/items/${item.id}/hand-off`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const s = await waitFor(async () => { const st = await state(); return st.stage === 'brief_review' && st.brief.id === r.body.brief_id && st; }, 'brief_review');
  const { rows: [tt] } = await q(
    `select t.key, t.label, t.playbook, t.starter_key, t.starter_version from brief b join task_type t on t.id = b.task_type_id where b.id = $1`,
    [r.body.brief_id]);
  assert.deepEqual(tt, { key: 'money_owed', label: 'payment reminder', playbook: 'general-draft', starter_key: 'money_owed', starter_version: 1 });
  assert.equal(jobsOf('chief_brief').at(-1).input.task.label, 'payment reminder');
  assert.deepEqual((await api('POST', `/api/briefs/${s.brief.id}/confirm`)).body, { ok: true, tasks: 1 });
  await settled();
  assert.equal((await events('task.handed_off')).at(-1).details.type, 'money_owed');

  // A kind the catalog does not cover has no starter.
  const { rows: [plain] } = await q(`select starter_key, starter_version from task_type where key = 'member_follow_ups'`);
  assert.deepEqual(plain, { starter_key: null, starter_version: null });

  // A kind made before the catalog, under a key the catalog now has: it keeps the label the
  // company already knows, and is linked to the starter the next time it is used. Once only.
  await q(`insert into task_type (company_id, key, label, playbook) values ($1, 'quotes', 'price quotes', 'general-draft')`, [company.id]);
  const linked = await mods.pool.tx((client) => mods.brief.ensureTaskType(client, company.id, 'quotes', 'anything'));
  assert.equal(linked.label, 'price quotes');
  assert.equal(linked.starter_key, 'quotes');
  assert.equal(linked.starter_version, 1);
  await q(`update task_type set starter_version = 7 where key = 'quotes'`);
  const again = await mods.pool.tx((client) => mods.brief.ensureTaskType(client, company.id, 'quotes', 'anything'));
  assert.equal(again.starter_version, 7, 'a linked kind is not touched again');

  // Now that the company has these kinds, Chief sees them as its own task types, not as catalog
  // entries, and a new item of a kind the company labelled itself keeps the company's label.
  mods.clock.setOffset(6 * DAY);
  assert.equal(await mods.daily.askDailyQuestion(company), true);
  fake.loadmap = () => ({
    say: 'One.',
    items: [{ title: 'Price the summer camp', detail: '', bucket: 'hand_off', reason: '', type_key: 'quotes', type_label: 'quote' }],
  });
  assert.equal((await api('POST', '/api/chief/message', { text: 'More fees to chase.' })).status, 202);
  await settled();
  fake.loadmap = null;
  const job = jobsOf('chief_loadmap').at(-1);
  assert.ok(job.input.task_types.some((t) => t.key === 'money_owed' && t.label === 'payment reminder'));
  assert.ok(job.input.task_types.some((t) => t.key === 'quotes' && t.label === 'price quotes'));
  assert.ok(!job.input.starters.some((x) => x.key === 'money_owed' || x.key === 'quotes'));
  const { rows: [priced] } = await q(`select type_key, type_label from load_item where title = 'Price the summer camp'`);
  assert.deepEqual(priced, { type_key: 'quotes', type_label: 'price quotes' });
  assert.equal((await events('loadmap.item_added')).at(-1).details.starter, 'quotes');
});
