// Company setup (C.1 to C.3): a blank company for a kids' basketball club. Setup names the
// company, the folder agents read and the red lines; day one is a general hand-off of the first
// answer; nothing touches the High Signal sample. Runs through the HTTP API with the real
// simulated runner (forked worker, real gate), on its own throwaway database.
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
let tmpReal;
let sampleName;
let sampleAdmin;
let admin;
const saved = {};
const jobs = [];

const CLUB = 'Downtown Hoops Kids Club';
const ABOUT = 'Weekend basketball for kids 8 to 12 in the downtown gym.';
const KID_LINES = ['Never contact a parent or a player.', "No child's personal details in drafts."];
const ANSWER = 'I spent Sunday night rebuilding the practice schedule by hand after the gym moved our Saturday slot, then rewrote the volunteer coach rota twice.';

let cookie = null;
async function api(method, p, body, { csrf = true, withCookie = true } = {}) {
  const headers = {};
  if (csrf) headers['x-nightshift'] = '1';
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie && withCookie) headers.cookie = cookie;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';')[0];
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
const state = async () => (await api('GET', '/api/state')).body;
const company = async () => (await q(`select * from company where slug = 'high-signal'`)).rows[0];
const events = async (kind) => (await q('select * from event where kind = $1 order by id', [kind])).rows;
const jobsOf = (purpose) => jobs.filter((j) => j.purpose === purpose);

before(async () => {
  db = await createTestDb();
  m = {
    env: await import('../server/env.js'),
    config: (await import('../server/config.js')).config,
    app: await import('../server/app.js'),
    runs: await import('../server/flow/runs.js'),
    runner: await import('../server/agents/runner.js'),
    pool: await import('../server/db/pool.js'),
    background: await import('../server/flow/background.js'),
    sse: await import('../server/sse.js'),
    company: await import('../server/flow/company.js'),
    setup: await import('../server/flow/company-setup.js'),
    brief: await import('../server/flow/brief.js'),
    queue: await import('../server/flow/queue.js'),
    standing: await import('../server/flow/standing.js'),
    feeder: await import('../server/guide/feeder.js'),
    prompts: await import('../server/agents/prompts.js'),
  };
  // Record every job, then run it for real in simulate mode.
  m.runs.setRunner(async (job, opts) => {
    jobs.push(job);
    return m.runner.runJob(job, opts);
  });

  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-hoops-'));
  tmpReal = fs.realpathSync(tmp);
  fs.writeFileSync(path.join(tmp, 'practice-schedule.txt'), 'Saturday 9am: U10. Saturday 10am: U12.\n');

  // A throwaway sample database, so nothing here can ever write to the shared highsignal_sample.
  sampleName = 'hs_company_test_' + crypto.randomBytes(5).toString('hex');
  admin = m.pool.adminPool();
  await admin.query(`create database ${sampleName}`);
  sampleAdmin = m.pool.adminPool(sampleName);
  await sampleAdmin.query(fs.readFileSync(path.join(m.env.ROOT, 'sample', 'highsignal', 'schema.sql'), 'utf8'));
  saved.SAMPLE_DATABASE_URL = process.env.SAMPLE_DATABASE_URL;
  const url = new URL(process.env.SAMPLE_DATABASE_URL);
  url.pathname = '/' + sampleName;
  process.env.SAMPLE_DATABASE_URL = url.toString();

  server = http.createServer(m.app.createApp());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  m.runs.setRunner(null);
  await m.background.settled();
  m.sse.closeStreams();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  process.env.SAMPLE_DATABASE_URL = saved.SAMPLE_DATABASE_URL;
  await sampleAdmin.end();
  await m.pool.closePools();
  await new Promise((r) => setTimeout(r, 250));
  await admin.query(`drop database if exists ${sampleName} with (force)`);
  await admin.end();
  await db.drop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const setupBody = (over = {}) => ({
  name: 'Coach Dana',
  password: 'correct horse',
  company: {
    name: CLUB,
    description: ABOUT,
    template: 'blank',
    workspace_dir: tmp,
    red_lines: [...m.config.company_defaults.red_lines, ...KID_LINES],
    web_search: false,
    ...over,
  },
});

// ---- unit checks ---------------------------------------------------------------------------

test('checkWorkspaceDir: Windows paths compare without case, and only the workspace folder inside Nightshift', () => {
  const { checkWorkspaceDir } = m.setup;
  // Folders that exist on this pretend Windows machine, lower case, no trailing backslash.
  const dirs = new Set(['c:', 'c:\\nightshift', 'c:\\nightshift\\server', 'c:\\nightshift\\workspace', 'c:\\users', 'c:\\users\\dana', 'd:\\club']);
  const opts = {
    platform: 'win32',
    root: 'C:\\Nightshift',
    home: 'C:\\Users\\Dana',
    stat: (p) => {
      if (!dirs.has(p.toLowerCase().replace(/\\+$/, ''))) throw new Error('missing');
      return { isDirectory: () => true };
    },
    realpath: (p) => p,
  };
  const code = (p) => { try { checkWorkspaceDir(p, opts); return 'ok'; } catch (e) { return e.code; } };
  assert.equal(checkWorkspaceDir('D:\\Club', opts), 'D:\\Club');
  assert.equal(checkWorkspaceDir('c:\\NIGHTSHIFT\\Workspace', opts), 'c:\\NIGHTSHIFT\\Workspace');
  assert.equal(code('c:\\nightshift'), 'bad_folder', 'project folder, other case');
  assert.equal(code('C:\\NightShift\\server'), 'bad_folder', 'inside the project, other case');
  assert.equal(code('c:\\users\\DANA'), 'bad_folder', 'home folder, other case');
  assert.equal(code('C:\\'), 'bad_folder', 'drive root');
  assert.equal(code('C:\\Users'), 'ok', 'a folder that holds home but not Nightshift is allowed');
  assert.equal(code('club'), 'bad_folder', 'relative');
  assert.equal(checkWorkspaceDir('  ', opts), null, 'empty means the default');
  assert.equal(checkWorkspaceDir(undefined, opts), null);
});

test('checkWorkspaceDir accepts Nightshift\'s own workspace folder', () => {
  const ws = path.join(m.env.ROOT, 'workspace');
  assert.equal(m.setup.checkWorkspaceDir(ws), fs.realpathSync(ws));
});

test('shortTitle cuts at a word, at most 80 characters', () => {
  const t = m.brief.shortTitle(ANSWER);
  assert.ok(t.length <= 80, t);
  // Either the first sentence (when it fits) or a cut at a word, marked with "...".
  const body = t.endsWith('...') ? t.slice(0, -3) : t;
  assert.ok(ANSWER.startsWith(body));
  assert.ok([' ', '.', '!', '?'].includes(ANSWER[body.length]), 'cut at a word or sentence');
  assert.equal(m.brief.shortTitle('  short  answer '), 'short answer');
  assert.equal(m.brief.shortTitle('x'.repeat(200)).length, 80);
  assert.equal(m.brief.shortTitle('Rewrote the schedule. Then I texted every coach one by one and it took forever to finish.'), 'Rewrote the schedule');
});

// ---- setup ---------------------------------------------------------------------------------

test('setup refuses folders agents must not read, and creates nothing', async () => {
  const file = path.join(tmp, 'practice-schedule.txt');
  const bad = {
    relative: 'hoops/files',
    missing: path.join(tmp, 'not-here'),
    file,
    'project root': m.env.ROOT,
    'inside the project': path.join(m.env.ROOT, 'server'),
    'parent of the project': path.dirname(m.env.ROOT),
    'filesystem root': path.parse(m.env.ROOT).root,
    'home folder': os.homedir(),
  };
  for (const [why, dir] of Object.entries(bad)) {
    const r = await api('POST', '/api/setup', setupBody({ workspace_dir: dir }));
    assert.equal(r.status, 400, why);
    assert.equal(r.body.error, 'bad_folder', why);
    assert.ok(r.body.message && !/\u2014/.test(r.body.message), `${why}: plain message`);
  }
  assert.equal((await api('POST', '/api/setup', setupBody({ template: 'other' }))).status, 400);
  assert.equal((await api('POST', '/api/setup', setupBody({ red_lines: ['x'.repeat(201)] }))).status, 400);
  assert.equal((await api('POST', '/api/setup', setupBody({ web_search: 'yes' }))).status, 400);
  assert.equal((await api('POST', '/api/setup', setupBody({ description: 'x'.repeat(281) }))).status, 400);
  assert.equal((await q(`select count(*)::int as n from member`)).rows[0].n, 0, 'no owner was created');
  assert.equal((await company()).setup_done, false);
});

test('setup as a blank kids club: name, description, folder, red lines, Applicant Reader retired', async () => {
  const r = await api('POST', '/api/setup', setupBody());
  assert.equal(r.status, 201);
  const c = await company();
  assert.equal(c.name, CLUB);
  assert.equal(c.description, ABOUT);
  assert.equal(c.template, 'blank');
  assert.equal(c.workspace_dir, tmpReal);
  assert.equal(c.web_search, false);
  assert.equal(c.setup_done, true);
  assert.equal(c.slug, 'high-signal', 'the internal slug stays');
  assert.deepEqual(c.red_lines, [...m.config.company_defaults.red_lines, ...KID_LINES]);

  const { rows: [reader] } = await q(`select * from agent where company_id = $1 and playbook = 'applicant-review'`, [c.id]);
  assert.equal(reader.retired, true);
  const [ev] = await events('company.set_up');
  assert.deepEqual(ev.details, { template: 'blank', has_folder: true, web_search: false, red_lines: 5 });
  assert.equal(ev.actor_type, 'member');
  assert.equal((await events('owner.created')).length, 1);

  const s = await state();
  assert.equal(s.stage, 'name_chief');
  assert.deepEqual(s.company, {
    id: c.id, name: CLUB, red_lines: c.red_lines, description: ABOUT, template: 'blank',
    web_search: false, folder: tmpReal, folder_is_default: false,
  });
  assert.equal(s.worker.name, 'Drafter');
  assert.ok(!s.agents.some((a) => a.id === reader.id || a.name === 'Applicant Reader'), 'retired agent hidden');
  assert.ok(s.agents.some((a) => a.name === 'Drafter'));
  const outside = await api('GET', '/api/state', undefined, { withCookie: false });
  assert.deepEqual(outside.body.company, { name: CLUB });
});

// ---- day one -------------------------------------------------------------------------------

test('first answer: one Load Map item and a Drafter brief about the answer, not applicants', async () => {
  assert.equal((await api('POST', '/api/chief/name', { name: 'Nova' })).status, 200);
  assert.equal((await api('POST', '/api/chief/message', { text: ANSWER })).status, 202);
  const s = await waitFor(async () => { const st = await state(); return st.stage === 'brief_review' && st; }, 'brief_review');
  const c = await company();

  const { rows: items } = await q('select * from load_item where company_id = $1', [c.id]);
  assert.equal(items.length, 1);
  const [item] = items;
  assert.equal(item.source, 'answer');
  assert.equal(item.bucket, 'hand_off');
  assert.equal(item.state, 'handed_off');
  assert.equal(item.type_key, 'general');
  assert.equal(item.title, m.brief.shortTitle(ANSWER));
  assert.equal(item.detail, ANSWER);
  const [answered] = await events('owner.answered');
  assert.equal(String(item.source_event_id), String(answered.id));

  const { rows: [brief] } = await q(
    `select b.*, t.key as type_key, a.name as worker_name from brief b
       join task_type t on t.id = b.task_type_id join agent a on a.id = b.worker_agent_id
      where b.id = $1`, [s.brief.id]);
  assert.equal(brief.load_item_id, item.id);
  assert.equal(brief.type_key, 'general');
  assert.equal(brief.worker_name, 'Drafter');
  assert.equal(item.brief_id, brief.id);
  assert.equal((await events('loadmap.item_handed_off')).length, 1);

  const [job] = jobsOf('chief_brief');
  assert.deepEqual(job.input.task, {
    key: 'general', label: 'General drafting', description: 'Draft what the owner described. Nothing is sent to anyone.',
  });
  assert.deepEqual(job.input.item, { title: item.title, detail: ANSWER });
  assert.equal(job.input.worker_name, 'Drafter');
  assert.deepEqual(job.input.red_lines, c.red_lines);
  assert.equal(job.input.company_name, CLUB);
  assert.equal(job.input.company_description, ABOUT);
  assert.equal(job.input.template, 'blank');
  assert.equal(job.input.web_search, false);

  // Chief's (simulated) brief is about the answer.
  const card = [s.brief.goal, s.brief.done_looks_like, s.brief.limits, s.brief.check_in, s.brief.access_needed, s.brief.chief_note].join(' ');
  assert.match(s.brief.goal, /practice schedule/);
  assert.doesNotMatch(card, /applica|High Signal/i);
  assert.equal(s.brief.access_needed, 'The company folder (read only).');

  const msgs = (await api('GET', '/api/thread')).body.messages;
  assert.deepEqual(msgs.slice(-3).map((x) => x.body.startsWith('[SIMULATED]') ? 'card' : x.body),
    [ANSWER, "Let's hand that off. I'll draft the brief.", 'card']);
  assert.equal(s.modules.briefs, 'unlocked');
  assert.equal(s.modules.needs_you, 'unlocked');
});

test('Chief prompts for a blank company name the club and never mention High Signal or applicants', async () => {
  const c = await company();
  const [briefJob] = jobsOf('chief_brief');
  const ctx = m.runs.chiefCompanyInput(c);
  assert.deepEqual(ctx, { company_name: CLUB, company_description: ABOUT, template: 'blank', web_search: false });
  const built = [
    m.prompts.buildPrompts(briefJob),
    m.prompts.buildPrompts({
      purpose: 'chief_chat',
      input: {
        ...ctx, owner_name: 'Coach Dana', chief_name: 'Nova', red_lines: c.red_lines,
        history: [{ author: 'chief', body: 'Hi.' }], text: 'What is next?',
        context: { stage: 'brief_review', inbox_open: 0, brief_goal: 'g', day: 1, modules: {}, standing: false },
      },
    }),
    m.prompts.buildPrompts({
      purpose: 'chief_loadmap',
      input: { ...ctx, owner_name: 'Coach Dana', chief_name: 'Nova', red_lines: c.red_lines, text: 'Schedules and rotas.', existing: [], task_types: [{ key: 'general', label: 'General drafting' }] },
    }),
  ];
  for (const p of built) {
    const all = p.systemPrompt + '\n' + p.prompt;
    assert.ok(all.includes(CLUB), 'names the club');
    assert.ok(p.systemPrompt.includes(ABOUT), 'says what it does');
    assert.doesNotMatch(all, /High Signal/i);
    assert.doesNotMatch(all, /applicant/i);
    assert.doesNotMatch(all, /entry rules/i);
    assert.ok(p.systemPrompt.includes(KID_LINES[0]), 'the club red lines');
    assert.ok(!/\u2014/.test(all), 'no em dashes');
  }
  assert.match(built[0].systemPrompt, /Web search is off/);
  // The applicant wording is still there for High Signal.
  const hs = m.prompts.buildPrompts({ ...briefJob, input: { ...briefJob.input, template: 'highsignal', item: undefined, task: m.brief.DAY_ONE_TASK } });
  assert.match(hs.systemPrompt, /new applicant to High Signal/);
});

test('confirm: one general task, run on the club folder with web search off', async () => {
  const s0 = await state();
  const r = await api('POST', `/api/briefs/${s0.brief.id}/confirm`);
  assert.deepEqual(r.body, { ok: true, tasks: 1 });
  const c = await company();
  await waitFor(async () => (await q(`select 1 from task where company_id = $1 and state = 'needs_you'`, [c.id])).rows.length, 'draft');
  await m.queue.queueIdle(c.id);

  const { rows: tasks } = await q(`select t.*, tt.key from task t join task_type tt on tt.id = t.task_type_id where t.company_id = $1`, [c.id]);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].key, 'general');
  const [job] = jobsOf('general_draft');
  assert.equal(job.agent.name, 'Drafter');
  assert.equal(job.input.sample_dir, tmpReal);
  assert.equal(job.input.web_search, false);
  assert.equal(jobsOf('applicant_review').length, 0);
  assert.ok(tasks[0].result.sources.includes('practice-schedule.txt'), 'the Drafter read the club folder through the gate');
  const handed = await events('task.handed_off');
  assert.equal(handed.length, 1);
  assert.equal(handed[0].details.type, 'general');

  const msgs = (await api('GET', '/api/thread')).body.messages.map((x) => x.body);
  assert.ok(msgs.includes('On it. Drafter has it. The draft lands in Needs You.'));
  assert.ok(!msgs.some((b) => /applicant/i.test(b)));
});

// ---- nothing touches the sample ------------------------------------------------------------

test('a blank company never feeds or polls the sample applications database', async () => {
  const c = await company();
  // A standing applicant brief planted on the blank company: without the gate it would be polled.
  const tt = await m.company.getTaskType(c.id, 'applicant_review');
  const { rows: [reader] } = await q(`select * from agent where company_id = $1 and playbook = 'applicant-review'`, [c.id]);
  await q(`insert into brief (company_id, task_type_id, state, goal, confirmed_at, worker_agent_id, standing)
           values ($1, $2, 'completed', 'g', now(), $3, true)`, [c.id, tt.id, reader.id]);

  // A High Signal company beside it, as the control: same calls, same database.
  const slug = 'hs-' + crypto.randomBytes(4).toString('hex');
  const { rows: [hs] } = await q(
    `insert into company (name, slug, template, web_search, setup_done) values ('HS Control', $1, 'highsignal', true, true) returning *`, [slug]);
  const { rows: [hsReader] } = await q(
    `insert into agent (company_id, kind, name, playbook, model, retired) values ($1, 'worker', 'Reader', 'applicant-review', 'm', true) returning *`, [hs.id]);
  const { rows: [hsType] } = await q(
    `insert into task_type (company_id, key, label, playbook) values ($1, 'applicant_review', 'Applicant review', 'applicant-review') returning *`, [hs.id]);
  await q(`insert into brief (company_id, task_type_id, state, goal, confirmed_at, worker_agent_id, standing)
           values ($1, $2, 'completed', 'g', now(), $3, true)`, [hs.id, hsType.id, hsReader.id]);

  const rows = async () => (await sampleAdmin.query('select id from applicant order by id')).rows;
  assert.equal(await m.feeder.feedSample(c, { database: sampleName, perDay: 2 }), 0);
  assert.equal((await rows()).length, 0, 'nothing written for the blank company');
  assert.equal((await events('sample.fed')).length, 0);
  assert.equal(await m.feeder.feedSample(hs, { database: sampleName, perDay: 2 }), 2, 'control: the sample company is fed');
  assert.equal((await rows()).length, 2);

  // Spy on the read-only pool: the blank company must not read it at all.
  const sp = m.pool.samplePool();
  const orig = sp.query.bind(sp);
  let reads = 0;
  sp.query = (...a) => { reads++; return orig(...a); };
  try {
    assert.equal(await m.standing.pollStanding(c), 0);
    assert.equal(await m.standing.pollStanding({ id: c.id }), 0, 'a partial company object is checked too');
    assert.equal(reads, 0, 'no read of the sample database');
    assert.equal(await m.standing.pollStanding(hs), 2, 'control: the sample company is polled');
    assert.equal(reads, 1);
  } finally {
    sp.query = orig;
  }
  const { rows: [{ n }] } = await q(
    `select count(*)::int as n from task t join task_type tt on tt.id = t.task_type_id where t.company_id = $1 and tt.key = 'applicant_review'`, [c.id]);
  assert.equal(n, 0);

  // The control's tasks belong to a retired agent: the queue never runs them.
  await m.queue.kickQueue(hs.id);
  await m.queue.queueIdle(hs.id);
  const { rows: left } = await q(`select state from task where company_id = $1`, [hs.id]);
  assert.deepEqual(left.map((t) => t.state), ['queued', 'queued']);
  assert.equal(jobsOf('applicant_review').length, 0);
});

test('retired agents never run: the queue skips their tasks and runAgent refuses them', async () => {
  const c = await company();
  const { rows: [reader] } = await q(`select * from agent where company_id = $1 and playbook = 'applicant-review'`, [c.id]);
  const gen = await m.company.getTaskType(c.id, 'general');
  const { rows: [brief] } = await q(
    `insert into brief (company_id, task_type_id, state, goal, confirmed_at, worker_agent_id)
     values ($1, $2, 'confirmed', 'g', now(), $3) returning *`, [c.id, gen.id, reader.id]);
  const { rows: [task] } = await q(
    `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label)
     values ($1, $2, $3, $4, 'x', 'x') returning *`, [c.id, brief.id, gen.id, reader.id]);
  const before = jobs.length;
  await m.queue.kickQueue(c.id);
  await m.queue.queueIdle(c.id);
  assert.equal((await q('select state from task where id = $1', [task.id])).rows[0].state, 'queued');
  assert.equal(jobs.length, before);

  const runsBefore = (await events('agent.run.started')).length;
  const r = await m.runs.runAgent({
    company: c, agent: reader, purpose: 'general_draft', rung: 'shadow', input: {}, subject: { type: 'task', id: task.id },
  });
  assert.equal(r.status, 'failed');
  assert.equal(r.error.code, 'retired');
  assert.equal((await events('agent.run.started')).length, runsBefore);
  assert.equal(jobs.length, before);
});

// ---- PATCH /api/company --------------------------------------------------------------------

test('PATCH /api/company: description, red lines, web search, folder back to the default', async () => {
  assert.equal((await api('PATCH', '/api/company', { description: 'x' }, { csrf: false })).status, 403);
  assert.equal((await api('PATCH', '/api/company', { description: 'x' }, { withCookie: false })).status, 401);
  let r = await api('PATCH', '/api/company', { workspace_dir: m.env.ROOT });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'bad_folder');
  assert.equal((await api('PATCH', '/api/company', { red_lines: ['  '] })).status, 400);
  assert.equal((await api('PATCH', '/api/company', { web_search: 1 })).status, 400);

  const lines = ['No agent sends anything.', ...KID_LINES];
  r = await api('PATCH', '/api/company', {
    description: 'Weekend and holiday basketball for kids.', red_lines: lines, web_search: true, workspace_dir: '',
  });
  assert.equal(r.status, 200);
  const ws = m.env.resolveFromRoot(m.config.company_defaults.workspace_dir);
  assert.deepEqual(r.body.company, {
    id: (await company()).id, name: CLUB, red_lines: lines, description: 'Weekend and holiday basketball for kids.',
    template: 'blank', web_search: true, folder: ws, folder_is_default: true,
  });
  const [ev] = await events('company.updated');
  assert.deepEqual(ev.details.fields.sort(), ['description', 'red_lines', 'web_search', 'workspace_dir']);
  assert.equal(ev.actor_type, 'member');

  // Nothing changed: nothing logged.
  r = await api('PATCH', '/api/company', { web_search: true });
  assert.equal(r.status, 200);
  assert.equal((await events('company.updated')).length, 1);

  // The folder is set again; the next job reads it, and web search follows the company.
  r = await api('PATCH', '/api/company', { workspace_dir: tmp });
  assert.equal(r.body.company.folder, tmpReal);
  const c = await company();
  assert.equal(m.company.companyFolder(c), tmpReal);
  assert.equal(m.company.companyFolder({ ...c, workspace_dir: null }), ws);
  assert.ok(fs.existsSync(ws));
  assert.equal(m.runs.chiefCompanyInput(c).web_search, m.config.general_draft.web_search === true);
});

test('setup with the High Signal template keeps its applicant red lines and adds the owner\'s', async () => {
  const slug = 'hs2-' + crypto.randomBytes(4).toString('hex');
  const { rows: [row] } = await q(
    `insert into company (name, slug, red_lines) values ('Old name', $1, '["No agent accepts an applicant."]') returning *`, [slug]);
  const out = await m.pool.tx((client) => m.setup.applyCompanySetup(client, {
    companyId: row.id, memberId: null,
    setup: { name: 'High Signal', description: 'A members club.', template: 'highsignal', workspace_dir: null, red_lines: ['No agent contacts anyone.'], web_search: undefined },
  }));
  assert.equal(out.template, 'highsignal');
  assert.equal(out.web_search, true);
  assert.equal(out.name, 'High Signal');
  assert.deepEqual(out.red_lines, ['No agent accepts an applicant.', 'No agent contacts anyone.']);
  assert.equal(m.company.companyFolder(out), m.env.resolveFromRoot(process.env.SAMPLE_PROJECT_DIR));
});

test('Load Map unlock maps later answers, not the day-one answer again, and offers no applicant type', async () => {
  const c = await company();
  const loadmap = await import('../server/flow/loadmap.js');
  const { logEvent } = await import('../server/events/log.js');
  const { rows: [owner] } = await q(`select id from member where company_id = $1`, [c.id]);
  await logEvent({
    company_id: c.id, actor_type: 'member', actor_id: owner.id, kind: 'owner.answered',
    details: { text: 'Chased the jersey order. Rewrote the parent newsletter.', daily: true, day: 'x' },
  });
  const before = (await q('select count(*)::int as n from load_item where company_id = $1', [c.id])).rows[0].n;
  assert.equal(before, 1, 'only the day-one item so far');
  const added = await loadmap.backfill(c.id);
  assert.ok(added > 0);
  const { rows: items } = await q('select title, source_event_id from load_item where company_id = $1 order by created_at', [c.id]);
  assert.equal(items.length, 1 + added);
  const [first] = await events('owner.answered');
  assert.equal(items.filter((i) => String(i.source_event_id) === String(first.id)).length, 1, 'day-one answer mapped once');
  const [job] = jobsOf('chief_loadmap');
  assert.ok(!job.input.task_types.some((t) => t.key === 'applicant_review'));
  assert.equal(job.input.template, 'blank');
});
