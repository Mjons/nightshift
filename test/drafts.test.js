// Phase 1.5, drafts you can use: Copy and Save to folder on every draft page, the one renderer,
// safe file names, the High Signal red line on the folder, and the Drafts list as a sixth piece
// (locked routes, the offer at four finished drafts, opening it early from chat, search and
// filters). Runs through the HTTP API with a fake runner, on its own throwaway database, and writes
// files only into temporary folders.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The High Signal folder for this file: a temporary one, so the red-line checks can look inside it.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-drafts-'));
const SAMPLE = path.join(TMP, 'highsignal-sample');
fs.mkdirSync(SAMPLE);
fs.writeFileSync(path.join(SAMPLE, 'entry-rules.md'), '# rules\n');
process.env.SAMPLE_PROJECT_DIR = SAMPLE;

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { createTestDb } from './helpers/testdb.js';

const DAY = 86_400_000;
const EXPORTS = path.join(TMP, 'exports');
const DEFAULT_WS = path.join(TMP, 'default-workspace');
const HOOPS = path.join(TMP, 'downtown_hoops');
fs.mkdirSync(DEFAULT_WS);
fs.mkdirSync(HOOPS);

let db;
let server;
let base;
let m;
let savedDefault;
const ids = {};

// ---- fake runner ---------------------------------------------------------------------------

const fake = { jobs: [], chat: null };
const usage = (job) => ({
  model: job.agent.model, tokens_in: 10, tokens_out: 5, tokens_cache_read: 0, tokens_cache_write: 0,
  cost_usd: 0.001, web_searches: 0, num_turns: 1, duration_ms: 5,
});
const ok = (job, structured) => ({
  ok: true, run_id: job.run_id, simulated: true, structured, text: JSON.stringify(structured),
  error: null, usage: usage(job), tool_calls: [], api_key_source: null,
});
const BRIEF = {
  say: 'Here is the brief.', matched_answer: true,
  goal: 'Draft it.', done_looks_like: 'A draft.', limits: 'Read only.', check_in: 'When done.', access_needed: 'None.',
};
async function fakeRunner(job) {
  fake.jobs.push(job);
  if (job.purpose === 'chief_brief') return ok(job, BRIEF);
  if (job.purpose === 'chief_chat') {
    const s = fake.chat || { reply: 'Noted.', unlock_request: null };
    fake.chat = null;
    return ok(job, s);
  }
  return { ok: false, run_id: job.run_id, simulated: true, structured: null, text: '', error: { code: 'sdk', message: 'not in this test' }, usage: usage(job), tool_calls: [], api_key_source: null };
}

// ---- helpers -------------------------------------------------------------------------------

const main = { cookie: null };
async function api(method, p, body, { csrf = true, jar = main } = {}) {
  const headers = {};
  if (csrf) headers['x-nightshift'] = '1';
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (jar.cookie) headers.cookie = jar.cookie;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const setCookie = res.headers.get('set-cookie');
  if (setCookie) jar.cookie = setCookie.split(';')[0];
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

const q = (text, params) => m.pool.query(text, params);
const one = async (text, params) => (await q(text, params)).rows[0];
const state = async () => (await api('GET', '/api/state')).body;
const eventsIn = async (cid, kind) => (await q('select * from event where company_id = $1 and kind = $2 order by id', [cid, kind])).rows;
const switchTo = async (cid) => assert.equal((await api('POST', `/api/companies/${cid}/switch`)).status, 200);
const filesIn = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
/** Every file anywhere under dir. */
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

const general = (title, over = {}) => ({
  title, summary: 'A short note for the parents.', draft: 'Hi all,\nPractice moves to 10:00 on Saturday.\nCoach',
  assumptions: ['You send it yourself.'], questions: ['Is the gym open?'], sources: ['Your answer'], ...over,
});
const page = (id) => ({
  applicant_id: id, headline: `Founder of ${id} Ltd`, summary: 'Facts only.',
  rule_checks: [
    { rule: 'revenue', status: 'shown', evidence: 'Says $2M.', note: '' },
    { rule: 'role', status: 'unclear', evidence: '', note: 'Title not given.' },
    { rule: 'track_record', status: 'not_shown', evidence: '', note: '' },
  ],
  unverified: ['$2M revenue'], questions: ['Gross or net?'], web_checks: [{ query: `${id} Ltd`, finding: 'Site exists.' }],
  sources: ['application record'],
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
    [cid, task.id, agent.id, key === 'applicant_review' ? `Draft page: ${label}` : `Draft: ${label}`, JSON.stringify({ type: key })]);
  return { item, task, agent };
}

const resolve = (itemId, payload) => api('POST', `/api/inbox/${itemId}/resolve`, payload);
const exportIt = (itemId, opts) => api('POST', `/api/inbox/${itemId}/export`, undefined, opts);
const textOf = (itemId) => api('GET', `/api/inbox/${itemId}/text`);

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
    guideState: await import('../server/guide/state.js'),
    company: await import('../server/flow/company.js'),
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
});

after(async () => {
  m.runs.setRunner(null);
  m.drafts._setExportsRoot(null);
  m.config.company_defaults.workspace_dir = savedDefault;
  m.clock.setOffset(0);
  await m.background.settled();
  m.sse.closeStreams();
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await m.pool.closePools();
  await new Promise((r) => setTimeout(r, 250));
  await db.drop();
  fs.rmSync(TMP, { recursive: true, force: true });
});

// ---- the renderer and file names (pure) ----------------------------------------------------

test('renderer: a general draft reads as plain markdown; Copy and the file share the body', () => {
  const { renderCopyText, renderDraftFile, renderDraftBody, draftTitle } = m.text;
  const r = general('Sending email to parents', { draft: 'Hi all,\r\nPractice moved.\u0007\nCoach', assumptions: [], questions: ['One\ntwo'] });
  const item = { subject_label: 'Email the parents', title: 'Draft: Email the parents', state: 'resolved', resolution: 'approved_edited' };
  assert.equal(draftTitle(r, item), 'Sending email to parents');
  const copy = renderCopyText(r, item);
  const body = renderDraftBody(r, item);
  assert.equal(copy, `# Sending email to parents\n\n${body}`);
  assert.match(body, /^For: Email the parents\n\nA short note for the parents\.\n\n## Draft\n\nHi all,\nPractice moved\.\nCoach\n\n## Assumptions\n\nNone\.\n\n## Questions for you\n\n- One\n  two\n\n## Sources\n\n- Your answer\n$/);
  assert.doesNotMatch(copy, /[\u0007\r]/, 'control characters and CR are gone');
  const file = renderDraftFile(r, item, { company: 'Downtown Hoops', agent: 'Drafter', day: '2026-11-28', status: 'approved_edited' });
  assert.equal(file, `# Sending email to parents\n\nCompany: Downtown Hoops\nDrafted by: Drafter\nDate: 2026-11-28\nStatus: Approved with your edits\n\n---\n\n${body}`);
  assert.doesNotMatch(file + copy, /\u2014/, 'no em dashes');
});

test('renderer: an applicant page lists the rule checks and never a verdict', () => {
  const { renderCopyText, renderDraftFile, draftTitle, STATUS_LABEL } = m.text;
  const item = { subject_label: 'Ada Lovelace', title: 'Draft page: Ada Lovelace', state: 'open' };
  assert.equal(draftTitle(page('app-1'), item), 'Draft page: Ada Lovelace');
  const copy = renderCopyText(page('app-1'), item);
  assert.match(copy, /^# Draft page: Ada Lovelace\n\nFounder of app-1 Ltd\n\nFacts only\.\n\n## Entry rules\n\n/);
  assert.match(copy, /- Revenue \(Owns a business at \$1M\+ a year\): Shown\n  Evidence: Says \$2M\./);
  assert.match(copy, /- Role \(VP or above at a \$10M\+ company\): Unclear\n  Evidence: No evidence in the application\.\n  Note: Title not given\./);
  assert.match(copy, /- Track record \(.*\): Not shown/);
  assert.match(copy, /It makes no decision\. A person decides\./);
  assert.match(copy, /## Web checks\n\n- app-1 Ltd: Site exists\./);
  assert.doesNotMatch(copy, /recommend|verdict|score|accept|reject/i);
  const file = renderDraftFile(page('app-1'), item, { company: 'High Signal', agent: 'Applicant Reader', day: '2026-11-28', status: 'waiting' });
  assert.match(file, /Status: Waiting for your review/);
  assert.ok(file.endsWith(copy.slice(copy.indexOf('\n\n') + 2)), 'same body as Copy');
  assert.deepEqual(Object.values(STATUS_LABEL).slice(0, 4), ['Waiting for your review', 'Approved', 'Approved with your edits', 'Sent back']);
  assert.equal(m.text.draftStatus({ state: 'resolved', resolution: 'sent_back' }), 'sent_back');
  assert.equal(m.text.draftStatus({ state: 'resolved', resolution: 'approved_untouched' }), 'approved');
});

test('file names are safe on Windows and Linux', () => {
  const { safeFileTitle, draftFileName } = m.text;
  assert.equal(safeFileTitle('Sending email to parents'), 'Sending email to parents');
  assert.equal(safeFileTitle(''), 'Draft');
  assert.equal(safeFileTitle('   ...  '), 'Draft');
  assert.equal(safeFileTitle('a<b>c:d"e/f\\g|h?i*j'), 'a b c d e f g h i j');
  assert.equal(safeFileTitle('../../etc/passwd'), 'etc passwd');
  assert.equal(safeFileTitle('..\\..\\Windows\\win.ini'), 'Windows win.ini');
  assert.equal(safeFileTitle('Tabs\tand\nnew lines\u0000'), 'Tabs and new lines');
  assert.equal(safeFileTitle('Ends with dots. . .'), 'Ends with dots');
  for (const r of ['CON', 'con', 'NUL', 'nul.txt', 'COM1', 'LPT9', 'aux']) assert.match(safeFileTitle(r), /^Draft /, r);
  assert.equal(safeFileTitle('Console'), 'Console', 'only the exact device names');
  assert.equal(safeFileTitle('x'.repeat(300)).length, 80);
  assert.ok(Buffer.byteLength(safeFileTitle('é'.repeat(300))) <= 160);
  assert.equal(draftFileName('2026-11-28', 'Sending email to parents'), '2026-11-28 Sending email to parents.md');
  assert.equal(draftFileName('2026-11-28', 'Sending email to parents', 3), '2026-11-28 Sending email to parents (3).md');
});

// ---- setup: High Signal, then blank companies ------------------------------------------------

test('setup: High Signal (seeded) has the drafts module row from migration 007, locked', async () => {
  assert.equal((await api('POST', '/api/setup', { name: 'Michael', password: 'correct horse' })).status, 201);
  assert.equal((await api('POST', '/api/chief/name', { name: 'Nova' })).status, 200);
  const s = await state();
  ids.hs = s.company.id;
  assert.equal(s.modules.drafts, 'locked');
  assert.equal(s.next_locked.module, 'load_map');
  // Once the Load Map is open, the Drafts list is the next locked piece, in turn.
  await q(`update module_state set status = 'unlocked' where company_id = $1 and module = 'load_map'`, [ids.hs]);
  assert.deepEqual((await state()).next_locked, {
    module: 'drafts', title: 'Drafts', hint: 'Unlocks when four of your drafts are finished (approved as is or with your edits).',
  });
  await q(`update module_state set status = 'locked' where company_id = $1 and module = 'load_map'`, [ids.hs]);
});

test('new blank companies start with the drafts module locked', async () => {
  const mk = async (name, workspace_dir) => {
    const r = await api('POST', '/api/companies', { name, template: 'blank', workspace_dir, web_search: false });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.company.id;
  };
  ids.hoops = await mk('Downtown Hoops', HOOPS);
  ids.one = await mk('Club One', '');
  ids.two = await mk('Club Two', '');
  for (const cid of [ids.hoops, ids.one, ids.two]) {
    const row = await one(`select status from module_state where company_id = $1 and module = 'drafts'`, [cid]);
    assert.equal(row.status, 'locked');
    // Chief is named in every company, so offers have someone to say them.
    await q(`update agent set name = 'Nova' where company_id = $1 and kind = 'chief'`, [cid]);
  }
  assert.equal((await state()).company.id, ids.two, 'the last one made is current');
});

// ---- Save to folder ------------------------------------------------------------------------

test('Save to folder: a company with its own folder, never overwriting, logged', async () => {
  await switchTo(ids.hoops);
  const { item, task, agent } = await makeDraft(ids.hoops, { result: general('Sending email to parents'), label: 'Email the parents' });
  ids.hoopsItem = item.id;
  const day = m.clock.dayKey((await one('select timezone from company where id = $1', [ids.hoops])).timezone);
  const folder = path.join(HOOPS, 'nightshift-drafts');

  const r = await exportIt(item.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.file, `${day} Sending email to parents.md`);
  assert.equal(r.body.folder, folder);
  assert.equal(r.body.path, path.join(folder, r.body.file));
  assert.equal(r.body.where, 'company');
  assert.equal(r.body.agents_read, true);
  const text = fs.readFileSync(r.body.path, 'utf8');
  assert.match(text, /^# Sending email to parents\n\nCompany: Downtown Hoops\nDrafted by: Drafter\n/);
  assert.match(text, new RegExp(`Date: ${day}\\nStatus: Waiting for your review\\n`));
  // Copy carries the same body.
  const copy = (await textOf(item.id)).body;
  assert.equal(copy.title, 'Sending email to parents');
  assert.ok(text.endsWith(copy.text.slice(copy.text.indexOf('\n\n') + 2)));

  // Two presses at once, then one more: three new files, nothing overwritten.
  const [a, b] = await Promise.all([exportIt(item.id), exportIt(item.id)]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.notEqual(a.body.file, b.body.file);
  const names = filesIn(folder).sort();
  assert.deepEqual(names, [
    `${day} Sending email to parents (2).md`, `${day} Sending email to parents (3).md`, `${day} Sending email to parents.md`,
  ]);
  assert.equal(fs.readFileSync(r.body.path, 'utf8'), text, 'the first file is unchanged');

  // After approval with edits the status line says so.
  assert.equal((await resolve(item.id, { action: 'approve_edited', edited_result: general('Sending email to parents', { draft: 'Edited.' }) })).status, 200);
  const after = await exportIt(item.id);
  assert.equal(after.body.file, `${day} Sending email to parents (4).md`);
  const edited = fs.readFileSync(after.body.path, 'utf8');
  assert.match(edited, /Status: Approved with your edits/);
  assert.match(edited, /## Draft\n\nEdited\./);

  const ev = await eventsIn(ids.hoops, 'draft.exported');
  assert.equal(ev.length, 4);
  assert.equal(ev[0].actor_type, 'member');
  assert.ok(ev[0].actor_id);
  assert.equal(ev[0].subject_type, 'task');
  assert.equal(ev[0].subject_id, task.id);
  assert.deepEqual(ev[0].details, { file: `${day} Sending email to parents.md`, needs_you_id: item.id, where: 'company', reason: 'own_folder', status: 'waiting' });
  assert.equal(ev[3].details.status, 'approved_edited');
  assert.ok(agent);
});

test('Save to folder: companies on the shared default folder never mix', async () => {
  await switchTo(ids.one);
  const d1 = await makeDraft(ids.one, { result: general('Same title') });
  const r1 = await exportIt(d1.item.id);
  await switchTo(ids.two);
  const d2 = await makeDraft(ids.two, { result: general('Same title') });
  const r2 = await exportIt(d2.item.id);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const slug1 = (await one('select slug from company where id = $1', [ids.one])).slug;
  const slug2 = (await one('select slug from company where id = $1', [ids.two])).slug;
  // No folder of their own: Nightshift's exports folder, one subfolder each, never the shared
  // workspace that every default-folder company's agents read.
  assert.equal(r1.body.folder, path.join(EXPORTS, slug1));
  assert.equal(r2.body.folder, path.join(EXPORTS, slug2));
  assert.notEqual(r1.body.folder, r2.body.folder);
  assert.equal(r1.body.where, 'exports');
  assert.equal(r1.body.reason, 'default');
  assert.equal(r1.body.agents_read, false);
  assert.deepEqual(walk(DEFAULT_WS), [], 'nothing saved in the shared workspace');
  assert.equal(r1.body.file, r2.body.file, 'the same name, each in its own folder');
  assert.match(fs.readFileSync(r1.body.path, 'utf8'), /Company: Club One/);
  assert.match(fs.readFileSync(r2.body.path, 'utf8'), /Company: Club Two/);
});

test('Save to folder: unsafe titles make safe names inside the folder', async () => {
  await switchTo(ids.two);
  const day = m.clock.dayKey((await one('select timezone from company where id = $1', [ids.two])).timezone);
  const folder = path.join(EXPORTS, (await one('select slug from company where id = $1', [ids.two])).slug);
  for (const [title, want] of [
    ['../../escape<>:"|?*', 'escape'], ['CON', 'Draft CON'], ['  trailing dots...  ', 'trailing dots'],
  ]) {
    const d = await makeDraft(ids.two, { result: general(title) });
    const r = await exportIt(d.item.id);
    assert.equal(r.status, 200, title);
    assert.equal(r.body.file, `${day} ${want}.md`, title);
    assert.equal(path.dirname(r.body.path), folder, title);
    assert.ok(fs.existsSync(r.body.path));
  }
  assert.equal(walk(TMP).filter((f) => /escape/.test(f)).length, 1, 'nothing landed outside the folder');
});

test('Save to folder: High Signal never writes into its project folder', async () => {
  await switchTo(ids.hs);
  const { item } = await makeDraft(ids.hs, { result: page('app-1001'), label: 'Ravi Menon' });
  ids.hsItem = item.id;
  const slug = (await one('select slug from company where id = $1', [ids.hs])).slug;
  const r = await exportIt(item.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.folder, path.join(EXPORTS, slug));
  assert.equal(r.body.where, 'exports');
  assert.equal(r.body.agents_read, false);
  assert.match(r.body.file, / Draft page Ravi Menon\.md$/);
  assert.match(fs.readFileSync(r.body.path, 'utf8'), /Drafted by: Applicant Reader/);
  assert.deepEqual(walk(SAMPLE).map((f) => path.basename(f)), ['entry-rules.md'], 'the sample folder is untouched');
});

test('Save to folder: the real-path check refuses the High Signal folder however it is reached', async () => {
  // 1. A blank company whose own folder is the High Signal folder: its drafts go to the exports folder.
  await q('update company set workspace_dir = $2 where id = $1', [ids.one, SAMPLE]);
  await switchTo(ids.one);
  const d1 = await makeDraft(ids.one, { result: general('Into the sample') });
  const r1 = await exportIt(d1.item.id);
  assert.equal(r1.status, 200);
  assert.equal(r1.body.where, 'exports');
  assert.ok(!m.drafts.within(r1.body.path, SAMPLE));

  // 2. A company folder whose nightshift-drafts is a link into the High Signal folder.
  const linked = path.join(TMP, 'linked-company');
  fs.mkdirSync(linked);
  fs.symlinkSync(SAMPLE, path.join(linked, 'nightshift-drafts'), 'junction');
  await q('update company set workspace_dir = $2 where id = $1', [ids.one, linked]);
  const r2 = await exportIt(d1.item.id);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.where, 'exports');
  assert.ok(!m.drafts.within(m.drafts.realish(r2.body.path), m.drafts.realish(SAMPLE)));

  // 3. Even the exports folder is refused when it would be inside the High Signal folder.
  m.drafts._setExportsRoot(path.join(SAMPLE, 'exports'));
  try {
    const r3 = await exportIt(d1.item.id);
    assert.equal(r3.status, 409);
    assert.equal(r3.body.error, 'blocked_folder');
    await switchTo(ids.hs);
    const r4 = await exportIt(ids.hsItem);
    assert.equal(r4.status, 409);
  } finally {
    m.drafts._setExportsRoot(EXPORTS);
  }
  assert.deepEqual(walk(SAMPLE).map((f) => path.basename(f)), ['entry-rules.md'], 'nothing was written inside the sample folder');
  assert.ok(!fs.existsSync(path.join(SAMPLE, 'exports')), 'not even a folder was made there');

  // 4. A company folder that is gone: a plain refusal, nothing made.
  await q('update company set workspace_dir = $2 where id = $1', [ids.one, path.join(TMP, 'gone')]);
  await switchTo(ids.one);
  const r5 = await exportIt(d1.item.id);
  assert.equal(r5.status, 409);
  assert.equal(r5.body.error, 'folder_missing');
  assert.ok(!fs.existsSync(path.join(TMP, 'gone')));
  await q('update company set workspace_dir = null where id = $1', [ids.one]);
});

test('Save to folder: never inside the shared workspace, even for a company whose own folder is in it', async () => {
  // A company whose own folder is a subfolder of the shared workspace: default-folder companies'
  // agents read all of it, so its drafts go to the exports folder instead.
  const sub = path.join(DEFAULT_WS, 'club-one-files');
  fs.mkdirSync(sub);
  await q('update company set workspace_dir = $2 where id = $1', [ids.one, sub]);
  await switchTo(ids.one);
  const d = await makeDraft(ids.one, { result: general('Kept out of the workspace') });
  const r = await exportIt(d.item.id);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.where, 'exports');
  assert.equal(r.body.reason, 'workspace');
  assert.equal(r.body.agents_read, false);
  assert.ok(!fs.existsSync(path.join(sub, 'nightshift-drafts')));

  // The same through the project's own workspace folder (what checkWorkspaceDir allows).
  const projectWs = path.join(m.env.ROOT, 'workspace', 'x-never-made');
  const t = m.drafts.exportTarget({ id: ids.one, slug: 'club-one', template: 'blank', workspace_dir: path.join(m.env.ROOT, 'workspace') });
  assert.equal(t.where, 'exports');
  assert.equal(t.reason, 'workspace');
  assert.ok(!fs.existsSync(projectWs));

  // Every target the companies here get is outside the shared workspace folders.
  const companies = (await q('select * from company')).rows;
  for (const co of companies) {
    let target;
    try { target = m.drafts.exportTarget(co); } catch (err) { assert.equal(err.status, 409); continue; }
    assert.equal(m.drafts.inSharedFolder(target.dir), false, co.name);
    assert.ok(!m.drafts.within(m.drafts.realish(target.dir), m.drafts.realish(DEFAULT_WS)), co.name);
    assert.ok(!m.drafts.within(m.drafts.realish(target.dir), m.drafts.realish(path.join(m.env.ROOT, 'workspace'))), co.name);
  }

  // Even the exports folder is refused if it were inside the shared workspace.
  m.drafts._setExportsRoot(path.join(DEFAULT_WS, 'exports'));
  try {
    const bad = await exportIt(d.item.id);
    assert.equal(bad.status, 409);
    assert.equal(bad.body.error, 'blocked_folder');
  } finally {
    m.drafts._setExportsRoot(EXPORTS);
  }
  assert.ok(!fs.existsSync(path.join(DEFAULT_WS, 'exports')));
  // Only the folder made above is in the shared workspace: no file was ever saved there.
  assert.deepEqual(walk(DEFAULT_WS), []);
  await q('update company set workspace_dir = null where id = $1', [ids.one]);
});

test('Copy and Save refuse other companies, unknown items, non-drafts and missing CSRF', async () => {
  await switchTo(ids.two);
  // The Hoops draft belongs to another company: it does not exist from here.
  assert.equal((await exportIt(ids.hoopsItem)).status, 404);
  assert.equal((await textOf(ids.hoopsItem)).status, 404);
  assert.equal((await exportIt(crypto.randomUUID())).status, 404);
  assert.equal((await exportIt('not-a-uuid')).status, 404);
  const cap = await one(
    `insert into needs_you (company_id, kind, title) values ($1, 'spend_cap', 'Cap') returning id`, [ids.two]);
  assert.equal((await exportIt(cap.id)).status, 404);
  assert.equal((await textOf(cap.id)).status, 404);
  const d = await makeDraft(ids.two, { result: general('Needs the header') });
  const r = await exportIt(d.item.id, { csrf: false });
  assert.equal(r.status, 403);
  assert.equal((await api('POST', `/api/inbox/${d.item.id}/export`, undefined, { jar: { cookie: null } })).status, 401);
});

test('only the owner route can write a draft file: no agent, queue or job imports exportDraft', () => {
  const root = path.join(m.env.ROOT, 'server');
  const users = walk(root).filter((f) => f.endsWith('.js') && /exportDraft/.test(fs.readFileSync(f, 'utf8')))
    .map((f) => path.relative(root, f).replace(/\\/g, '/')).sort();
  assert.deepEqual(users, ['flow/drafts.js', 'routes/drafts.js']);
});

// ---- the Drafts module ---------------------------------------------------------------------

test('Drafts list routes are 403 locked while locked; Copy and Save are not', async () => {
  await switchTo(ids.hoops);
  for (const p of ['/api/drafts', '/api/drafts?q=x', '/api/drafts?filter=approved']) {
    const r = await api('GET', p);
    assert.equal(r.status, 403, p);
    assert.equal(r.body.error, 'locked');
  }
  assert.equal((await textOf(ids.hoopsItem)).status, 200);
});

test('Chief offers the Drafts list at four finished drafts, not before; sent back does not count', async () => {
  // Club Two: its own company, so other tests' approvals do not count here.
  await switchTo(ids.two);
  const co = await one('select * from company where id = $1', [ids.two]);
  m.clock.setOffset(DAY); // day 2: offers may start
  // Clear what earlier tests left open in this company.
  await q(`update needs_you set state = 'resolved', resolution = 'dismiss' where company_id = $1 and state = 'open'`, [ids.two]);

  const drafts = [];
  for (let i = 0; i < 5; i++) drafts.push(await makeDraft(ids.two, { result: general(`Note ${i}`) }));
  assert.equal((await resolve(drafts[0].item.id, { action: 'approve' })).status, 200);
  assert.equal((await resolve(drafts[1].item.id, { action: 'approve_edited', edited_result: general('Note 1', { draft: 'Changed.' }) })).status, 200);
  assert.equal((await resolve(drafts[2].item.id, { action: 'send_back', note: 'Shorter please.' })).status, 200);
  assert.equal((await resolve(drafts[3].item.id, { action: 'approve' })).status, 200);
  assert.equal(await m.engine.evaluate(co), null, 'three finished drafts and one sent back: no offer yet');
  assert.equal((await one(`select status from module_state where company_id = $1 and module = 'drafts'`, [ids.two])).status, 'locked');

  assert.equal((await resolve(drafts[4].item.id, { action: 'approve' })).status, 200);
  const offer = await m.engine.evaluate(co);
  assert.ok(offer);
  assert.equal(offer.module, 'drafts');
  assert.equal(offer.kind, 'unlock');
  assert.equal(offer.subject_key, 'drafts');
  assert.equal(offer.say, 'You have 4 finished drafts. Want one place to find them?');
  const s = await state();
  assert.equal(s.modules.drafts, 'offered');
  assert.equal(s.offer.cta, 'Show me');
  assert.equal(await m.engine.evaluate(co), null, 'one offer at a time, one a day');

  const r = await api('POST', `/api/offers/${offer.id}/answer`, { answer: 'accepted' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal((await state()).modules.drafts, 'unlocked');
  assert.equal((await api('GET', '/api/drafts')).status, 200);
});

test('Drafts list: newest first, search over the title, filters, paging, this company only', async () => {
  await switchTo(ids.two);
  const all = (await api('GET', '/api/drafts')).body;
  const titles = all.drafts.map((d) => d.title);
  assert.equal(all.total, all.counts.all);
  assert.equal(all.total, all.drafts.length);
  // Newest first: the last made is first.
  const made = (await q(`select n.id from needs_you n where n.company_id = $1 and n.kind = 'draft_review' order by n.created_at desc, n.id desc`, [ids.two])).rows.map((r) => r.id);
  assert.deepEqual(all.drafts.map((d) => d.id), made);
  assert.ok(titles.includes('Note 4'));
  assert.ok(!titles.includes('Sending email to parents'), 'another company\'s drafts never show');
  const n4 = all.drafts.find((d) => d.title === 'Note 4');
  assert.equal(n4.status, 'approved');
  assert.equal(n4.status_label, 'Approved');
  assert.equal(n4.agent_name, 'Drafter');
  assert.equal(n4.kind, 'draft');
  assert.equal(all.drafts.find((d) => d.title === 'Note 1').status, 'approved_edited');

  const approved = (await api('GET', '/api/drafts?filter=approved')).body;
  assert.deepEqual(approved.drafts.map((d) => d.title).sort(), ['Note 0', 'Note 1', 'Note 3', 'Note 4']);
  assert.equal(approved.total, 4);
  const back = (await api('GET', '/api/drafts?filter=sent_back')).body;
  assert.deepEqual(back.drafts.map((d) => d.title), ['Note 2']);
  assert.equal(back.drafts[0].status_label, 'Sent back');
  const waiting = (await api('GET', '/api/drafts?filter=waiting')).body;
  assert.ok(waiting.drafts.every((d) => d.status === 'waiting'));
  assert.equal(all.counts.approved, 4);
  assert.equal(all.counts.sent_back, 1);

  const found = (await api('GET', '/api/drafts?q=note%203')).body;
  assert.deepEqual(found.drafts.map((d) => d.title), ['Note 3']);
  assert.deepEqual((await api('GET', '/api/drafts?q=NOTE%202&filter=approved')).body.drafts, []);
  // LIKE wildcards are plain text.
  assert.deepEqual((await api('GET', '/api/drafts?q=%25')).body.drafts, []);
  assert.deepEqual((await api('GET', '/api/drafts?q=_')).body.drafts, []);

  const p1 = (await api('GET', '/api/drafts?limit=2')).body;
  const p2 = (await api('GET', '/api/drafts?limit=2&offset=2')).body;
  assert.deepEqual([...p1.drafts, ...p2.drafts].map((d) => d.id), made.slice(0, 4));
  assert.equal(p1.total, all.total);

  for (const bad of ['filter=done', 'limit=0', 'limit=101', 'offset=-1', 'limit=abc', 'filter=all&filter=waiting', `q=${'x'.repeat(101)}`]) {
    assert.equal((await api('GET', `/api/drafts?${bad}`)).status, 400, bad);
  }
  // Each row opens its draft page.
  const open = await api('GET', `/api/inbox/${n4.id}`);
  assert.equal(open.status, 200);
  assert.equal(open.body.task.result.title, 'Note 4');
});

test('asking Chief "where are my drafts?" opens the Drafts list at once', async () => {
  await switchTo(ids.hs);
  // High Signal has a confirmed brief with a draft by now, so a message is free chat.
  const s0 = await state();
  assert.equal(s0.stage, 'results');
  assert.equal(s0.modules.drafts, 'locked');
  fake.chat = { reply: 'Opening your Drafts list now.', unlock_request: 'drafts' };
  assert.equal((await api('POST', '/api/chief/message', { text: 'Where are my drafts?' })).status, 202);
  await waitFor(async () => (await state()).modules.drafts === 'unlocked', 'drafts unlocked');
  await m.background.settled();
  const req = await eventsIn(ids.hs, 'module.requested');
  assert.deepEqual(req.at(-1).details, { module: 'drafts', via: 'chat' });
  assert.equal((await api('GET', '/api/drafts')).status, 200);

  const job = fake.jobs.filter((j) => j.purpose === 'chief_chat').at(-1);
  assert.ok(job.input.framework.unlocks.some((u) => u.title === 'Drafts'));
  const { buildPrompts } = await import('../server/agents/prompts.js');
  const p = buildPrompts(job);
  assert.match(p.systemPrompt, /drafts: the Drafts list/);
  assert.match(p.systemPrompt, /Asking where their drafts are, to see all their drafts, or to find an old draft is asking for drafts: set it to "drafts"/);
  assert.match(p.systemPrompt, /Where drafts go\./);
  assert.match(p.systemPrompt, /Save to folder/);
  assert.match(p.systemPrompt, /Drafts: Unlocks when four of your drafts are finished/);
  assert.match(p.systemPrompt, /never in the High Signal project folder/);
  assert.doesNotMatch(p.systemPrompt, /\u2014/);
});

test('simulated chat and the chat whitelist know the Drafts list', async () => {
  const { simulatedUnlock } = await import('../server/agents/simulate.js');
  for (const t of ['Where are my drafts?', 'where did my draft go?', 'Show me all my drafts', 'open the drafts list', 'Can I see my old drafts']) {
    assert.equal(simulatedUnlock(t), 'drafts', t);
  }
  for (const t of ['Approve the draft', 'The draft looks good.', 'How is it going?']) assert.equal(simulatedUnlock(t), null, t);
  const { UNLOCK_MODULES, validate } = await import('../server/agents/schemas.js');
  assert.ok(UNLOCK_MODULES.includes('drafts'));
  assert.equal(validate('ChatReply', { reply: 'ok', unlock_request: 'drafts' }).value.unlock_request, 'drafts');
  const { validateChatReply, UNLOCKABLE } = await import('../server/flow/shapes.js');
  assert.ok(UNLOCKABLE.includes('drafts'));
  assert.equal(validateChatReply({ reply: 'ok', unlock_request: 'drafts' }).value.unlock_request, 'drafts');
  assert.ok(m.chat.UNLOCKABLE.includes('drafts'));
  const { EFFECTS } = await import('../server/guide/effects.js');
  assert.equal(EFFECTS.drafts.accept, null);
  const { FRESH_MODULES } = await import('../server/flow/companies.js');
  assert.ok(FRESH_MODULES.some(([mod, st]) => mod === 'drafts' && st === 'locked'));
});

test('Chief\'s guide answers where a draft went, in plain words', async () => {
  const { chiefGuide } = await import('../server/chief/guide.js');
  const fw = { limits: { first_offer_day: 2 }, unlocks: [{ title: 'Drafts', hint: 'Unlocks when four of your drafts are finished (approved as is or with your edits).' }] };
  const blank = chiefGuide({ framework: fw, highsignal: false });
  assert.match(blank, /Where drafts go\. A draft waiting for review is in Needs You\. Once reviewed it moves to Done/);
  assert.match(blank, /Copy \(puts the draft on the clipboard as plain text\) and Save to folder/);
  assert.match(blank, /the file goes in a nightshift-drafts folder inside it, and that company's agents can read it/);
  assert.match(blank, /With no folder of its own \(or one inside Nightshift's shared workspace folder\), the file goes in Nightshift's own exports folder, which agents never read\./);
  assert.match(blank, /- Drafts: Unlocks when four of your drafts are finished/);
  const hs = chiefGuide({ framework: fw, highsignal: true });
  assert.match(hs, /never in the High Signal project folder/);
  assert.doesNotMatch(blank + hs, /\u2014/);
});

test('the drafts events carry a company and plain labels exist', async () => {
  const { rows } = await q(`select count(*)::int as n from event where kind = 'draft.exported' and company_id is null`);
  assert.equal(rows[0].n, 0);
  const activity = fs.readFileSync(path.join(m.env.ROOT, 'client', 'src', 'components', 'Activity.jsx'), 'utf8');
  assert.match(activity, /'draft\.exported': 'Draft saved to folder'/);
  const chat = fs.readFileSync(path.join(m.env.ROOT, 'server', 'flow', 'chat.js'), 'utf8');
  assert.match(chat, /'draft\.exported': 'Draft saved to folder'/);
});
