// Company setup (C.1): an old client that sends no `company` still gets the High Signal sample,
// exactly as in Phase 0 and Phase 1. Own throwaway database, fake runner.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestDb } from './helpers/testdb.js';

let db;
let server;
let base;
let m;
let cookie = null;
const jobs = [];

const BRIEF = {
  say: 'Here is the brief.', matched_answer: true,
  goal: 'Draft pages.', done_looks_like: 'Pages in Needs You.', limits: 'Read only.', check_in: 'As they finish.', access_needed: 'Folder.',
};

async function api(method, p, body) {
  const headers = { 'x-nightshift': '1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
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
const state = async () => (await api('GET', '/api/state')).body;

before(async () => {
  db = await createTestDb();
  m = {
    env: await import('../server/env.js'),
    app: await import('../server/app.js'),
    runs: await import('../server/flow/runs.js'),
    pool: await import('../server/db/pool.js'),
    background: await import('../server/flow/background.js'),
    sse: await import('../server/sse.js'),
  };
  m.runs.setRunner(async (job) => {
    jobs.push(job);
    return {
      ok: true, run_id: job.run_id, simulated: true, structured: BRIEF, text: '', error: null, tool_calls: [], api_key_source: null,
      usage: { model: 'm', tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0, cost_usd: 0, web_searches: 0, num_turns: 1, duration_ms: 1 },
    };
  });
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
  await m.pool.closePools();
  await new Promise((r) => setTimeout(r, 250));
  await db.drop();
});

test('setup without company: the High Signal sample, web search on, Applicant Reader working', async () => {
  const before = (await q(`select template, setup_done from company where slug = 'high-signal'`)).rows[0];
  assert.deepEqual(before, { template: 'blank', setup_done: false }, 'a fresh install starts unset');

  assert.equal((await api('POST', '/api/setup', { name: 'Sam', password: 'correct horse' })).status, 201);
  const { rows: [c] } = await q(`select * from company where slug = 'high-signal'`);
  assert.equal(c.name, 'High Signal');
  assert.equal(c.template, 'highsignal');
  assert.equal(c.web_search, true);
  assert.equal(c.setup_done, true);
  assert.equal(c.workspace_dir, null);
  assert.deepEqual(c.red_lines, ['No agent accepts an applicant.', 'No agent rejects an applicant.', 'No agent contacts an applicant.']);
  const { rows: [reader] } = await q(`select * from agent where company_id = $1 and playbook = 'applicant-review'`, [c.id]);
  assert.equal(reader.retired, false);
  const { rows: [ev] } = await q(`select details from event where kind = 'company.set_up'`);
  assert.deepEqual(ev.details, { template: 'highsignal', has_folder: false, web_search: true, red_lines: 3 });

  const s = await state();
  assert.equal(s.company.template, 'highsignal');
  assert.equal(s.company.web_search, true);
  assert.equal(s.company.folder, m.env.resolveFromRoot(process.env.SAMPLE_PROJECT_DIR));
  assert.equal(s.company.folder_is_default, true);
  assert.equal(s.worker.name, 'Applicant Reader');
  assert.ok(s.agents.some((a) => a.name === 'Applicant Reader'));
});

test('the first answer still drafts the applicant review brief, with High Signal in Chief\'s input', async () => {
  assert.equal((await api('POST', '/api/chief/name', { name: 'Nova' })).status, 200);
  assert.equal((await api('POST', '/api/chief/message', { text: 'I read forty applications by hand.' })).status, 202);
  await waitFor(async () => (await state()).stage === 'brief_review', 'brief_review');
  const [job] = jobs.filter((j) => j.purpose === 'chief_brief');
  assert.equal(job.input.task.key, 'applicant_review');
  assert.equal(job.input.item, undefined);
  assert.equal(job.input.template, 'highsignal');
  assert.equal(job.input.company_description, '');
  assert.equal(job.input.worker_name, 'Applicant Reader');
  assert.equal((await q('select count(*)::int as n from load_item')).rows[0].n, 0, 'no Load Map item on the applicant path');
});
