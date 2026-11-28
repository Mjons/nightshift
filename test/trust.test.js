// Trust Ladder, outward actions, Keyring, standing briefs and the general Drafter, end to end
// against real databases with a fake runner standing in for Claude.
//
// The applications database here is a THROWAWAY copy made for this file (never the shared dev
// highsignal_sample), with its own status-only role, so mark_reviewed really writes and the test
// can check it. Each scenario gets its own company, because the event log is append-only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../server/env.js';
import { createTestDb } from './helpers/testdb.js';

const hex = crypto.randomBytes(4).toString('hex');
const SAMPLE_DB = `ns_trust_sample_${hex}`;
const WRITER = `ns_trust_writer_${hex}`;
const APPLICANTS = Array.from({ length: 30 }, (_, i) => `app-${2001 + i}`);

let db;
let adminRoot;   // admin on the cluster's default database
let sampleAdmin; // admin on the throwaway applications database
let m = {};      // imported modules

const fake = { jobs: [], actions: null, structured: null, error: null };

before(async () => {
  const { adminPool } = await import('../server/db/pool.js');
  adminRoot = adminPool();
  await adminRoot.query(`create database ${SAMPLE_DB}`);
  sampleAdmin = adminPool(SAMPLE_DB);
  await sampleAdmin.query(fs.readFileSync(path.join(ROOT, 'sample', 'highsignal', 'schema.sql'), 'utf8'));
  for (const [i, id] of APPLICANTS.entries()) {
    await sampleAdmin.query(
      `insert into applicant (id, full_name, email, status, submitted_at)
       values ($1, $2, $3, 'new', now() - make_interval(mins => $4))`,
      [id, `Person ${id}`, `${id}@example.test`, APPLICANTS.length - i]);
  }
  // Same column grants as the real highsignal_status_writer: see id and status, change status.
  const password = crypto.randomBytes(18).toString('hex');
  await adminRoot.query(`create role ${WRITER} login password '${password}'`);
  await adminRoot.query(`grant connect on database ${SAMPLE_DB} to ${WRITER}, highsignal_readonly`);
  await sampleAdmin.query(`grant usage on schema public to ${WRITER}`);
  await sampleAdmin.query(`grant select (id, status) on applicant to ${WRITER}`);
  await sampleAdmin.query(`grant update (status) on applicant to ${WRITER}`);

  // The read-only login, pointed at the throwaway database; the status login, at the same.
  const readUrl = new URL(process.env.SAMPLE_DATABASE_URL);
  readUrl.pathname = '/' + SAMPLE_DB;
  process.env.SAMPLE_DATABASE_URL = readUrl.toString();
  const writeUrl = new URL(process.env.ADMIN_DATABASE_URL);
  writeUrl.username = WRITER;
  writeUrl.password = password;
  writeUrl.pathname = '/' + SAMPLE_DB;
  process.env.SAMPLE_STATUS_URL = writeUrl.toString();

  db = await createTestDb();
  m.pool = await import('../server/db/pool.js');
  m.log = await import('../server/events/log.js');
  m.clock = await import('../server/clock.js');
  m.config = (await import('../server/config.js')).config;
  m.runs = await import('../server/flow/runs.js');
  m.queue = await import('../server/flow/queue.js');
  m.inbox = await import('../server/flow/inbox.js');
  m.company = await import('../server/flow/company.js');
  m.trust = await import('../server/flow/trust.js');
  m.keyring = await import('../server/flow/keyring.js');
  m.actions = await import('../server/flow/actions.js');
  m.standing = await import('../server/flow/standing.js');
  m.trustState = await import('../server/flow/trust-state.js');
  m.spend = await import('../server/flow/spend.js');
  m.background = await import('../server/flow/background.js');
  m.runs.setRunner(fakeRunner);
});

after(async () => {
  m.runs?.setRunner(null);
  m.clock?.setOffset(0);
  await m.background?.settled();
  await m.pool?.closePools();
  await sampleAdmin?.end();
  await new Promise((r) => setTimeout(r, 250));
  await db?.drop();
  await adminRoot.query(`drop database if exists ${SAMPLE_DB} with (force)`);
  await adminRoot.query(`drop role if exists ${WRITER}`);
  await adminRoot.end();
});

// ---- fake runner ---------------------------------------------------------------------------

const usage = (job) => ({
  model: job.agent.model, tokens_in: 10, tokens_out: 10, tokens_cache_read: 0, tokens_cache_write: 0,
  cost_usd: 0.001, web_searches: 0, num_turns: 1, duration_ms: 1,
});

const page = (id) => ({
  applicant_id: id, headline: `Applicant ${id}`, summary: 'Facts only.',
  rule_checks: ['revenue', 'role', 'track_record'].map((rule) => ({ rule, status: 'unclear', evidence: '', note: '' })),
  unverified: [], questions: [], web_checks: [], sources: ['application record'],
});

const general = (title) => ({
  title: `Draft for ${title}`, summary: 'A short draft.', draft: '[SIMULATED] Hello there.',
  assumptions: ['Friendly tone'], questions: [], sources: [],
});

async function fakeRunner(job) {
  fake.jobs.push(job);
  const base = { run_id: job.run_id, simulated: true, text: '', tool_calls: [], api_key_source: null, usage: usage(job) };
  if (fake.error) return { ...base, ok: false, structured: null, error: { code: fake.error, message: 'fake' }, actions: [] };
  let structured;
  let actions = [];
  if (job.purpose === 'applicant_review') {
    structured = page(job.input.applicant_id);
    // Asks even at Shadow, to prove the server drops it there.
    actions = fake.actions ? fake.actions(job) : [{ action: 'mark_reviewed', params: { applicant_id: job.input.applicant_id } }];
  } else {
    structured = fake.structured ? fake.structured(job) : general(job.input.item.title);
  }
  return { ...base, ok: true, error: null, structured, actions };
}

// ---- helpers -------------------------------------------------------------------------------

const q = (text, params) => m.pool.query(text, params);
const status = async (id) => (await sampleAdmin.query('select status from applicant where id = $1', [id])).rows[0]?.status;
const events = async (c, kind) => (await q('select * from event where company_id = $1 and kind = $2 order by id', [c.id, kind])).rows;

let nextApplicant = 0;
const takeApplicants = (n) => APPLICANTS.slice(nextApplicant, (nextApplicant += n));

/** A company with an owner, Chief, the Applicant Reader, the Drafter, both task types and a thread. */
async function makeCompany({ rung = 'shadow' } = {}) {
  const slug = 'trust-' + crypto.randomBytes(4).toString('hex');
  const { rows: [company] } = await q(
    `insert into company (name, slug, timezone, template, web_search) values ($1, $2, 'America/Toronto', 'highsignal', true) returning *`, ['Test ' + slug, slug]);
  const { rows: [owner] } = await q(
    `insert into member (company_id, name, role, password_hash) values ($1, 'Sam', 'owner', 'x') returning *`, [company.id]);
  const agent = async (kind, playbook, name) => (await q(
    `insert into agent (company_id, kind, name, playbook, model) values ($1, $2, $3, $4, 'test-model') returning *`,
    [company.id, kind, name, playbook])).rows[0];
  const chief = await agent('chief', 'chief', 'Nova');
  const reader = await agent('worker', 'applicant-review', 'Applicant Reader');
  const drafter = await agent('worker', 'general-draft', 'Drafter');
  const type = async (key, label, playbook) => (await q(
    `insert into task_type (company_id, key, label, playbook) values ($1, $2, $3, $4) returning *`,
    [company.id, key, label, playbook])).rows[0];
  const ar = await type('applicant_review', 'Applicant review', 'applicant-review');
  const gen = await type('general', 'General drafting', 'general-draft');
  await q(`insert into trust (company_id, agent_id, task_type_id, rung) values ($1, $2, $3, $4)`, [company.id, reader.id, ar.id, rung]);
  await q(`insert into trust (company_id, agent_id, task_type_id, rung) values ($1, $2, $3, 'shadow')`, [company.id, drafter.id, gen.id]);
  await q(`insert into module_state (company_id, module, status) values ($1, 'keyring', 'locked')`, [company.id]);
  await m.pool.tx((client) => m.company.ensureThread(client, { companyId: company.id, ownerId: owner.id, chiefId: chief.id }));
  return { company, owner, chief, reader, drafter, ar, gen };
}

/** A confirmed brief with one task per ref, run through the real queue. -> tasks in order */
async function runApplicantTasks(c, refs) {
  const { rows: [brief] } = await q(
    `insert into brief (company_id, task_type_id, state, goal, confirmed_at, worker_agent_id)
     values ($1, $2, 'confirmed', 'g', now(), $3) returning *`, [c.company.id, c.ar.id, c.reader.id]);
  for (const [i, ref] of refs.entries()) {
    await q(
      `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label, created_at)
       values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
      [c.company.id, brief.id, c.ar.id, c.reader.id, ref, `Person ${ref}`, i]);
  }
  await m.queue.kickQueue(c.company.id);
  await m.queue.queueIdle(c.company.id);
  return (await q('select * from task where brief_id = $1 order by created_at', [brief.id])).rows;
}

const itemFor = async (taskId) => (await q(`select * from needs_you where task_id = $1 and kind = 'draft_review'`, [taskId])).rows[0];
const resolve = (c, item, action, extra = {}) =>
  m.inbox.resolveItem({ companyId: c.company.id, memberId: c.owner.id, itemId: item.id, action, ...extra });
const actionsOf = async (taskId) => (await q('select * from pending_action where task_id = $1 order by created_at', [taskId])).rows;

/** Accepts a keyring offer the way the guide engine would: inside a transaction. */
async function grant(c, { days, tweak } = {}) {
  const subject = {
    agent_id: c.reader.id, task_type_id: c.ar.id, type: 'applicant_review', action: 'mark_reviewed',
    action_label: 'mark applicants reviewed', scope_label: 'Status only', days: days ?? 7,
  };
  const { rows: [offer] } = await q(
    `insert into offer (company_id, module, say, kind, subject, subject_key, status)
     values ($1, 'keyring', 'Give access?', 'access', $2, $3, 'open') returning *`,
    [c.company.id, JSON.stringify(subject), `keyring:${c.reader.id}:mark_reviewed`]);
  return m.pool.tx((client) => m.keyring.grantFromOffer(client, { company: c.company, offer, tweak, memberId: c.owner.id }));
}

// ---- tests ---------------------------------------------------------------------------------

test('shadow: drafts go to Needs You; action requests are dropped and logged as denied', async () => {
  const c = await makeCompany({ rung: 'shadow' });
  const [ref] = takeApplicants(1);
  const [task] = await runApplicantTasks(c, [ref]);
  assert.equal(task.state, 'needs_you');
  assert.equal(task.rung, 'shadow');
  assert.equal((await actionsOf(task.id)).length, 0, 'no pending action at Shadow');
  const [denied] = await events(c.company, 'tool.denied');
  assert.equal(denied.details.tool, 'mcp__highsignal__request_mark_reviewed');
  assert.equal(denied.details.red_line, true);
  const item = await itemFor(task.id);
  assert.equal(item.title, `Draft page: Person ${ref}`);
  assert.equal(item.body.pending_action_ids, undefined);
  const job = fake.jobs.at(-1);
  assert.equal(job.rung, 'shadow');
  assert.equal(job.purpose, 'applicant_review');
  assert.deepEqual(job.input.lessons, []);
  assert.equal(job.input.worker_name, 'Applicant Reader');
  await resolve(c, item, 'approve');
  assert.equal(await status(ref), 'new', 'nothing was written');
  assert.equal((await q('select streak from trust where agent_id = $1', [c.reader.id])).rows[0].streak, 1);
});

test('copilot: actions wait on the draft; approve without a grant blocks once; a grant runs them', async () => {
  const c = await makeCompany({ rung: 'copilot' });
  const refs = takeApplicants(3);
  const tasks = await runApplicantTasks(c, refs.slice(0, 2));
  for (const t of tasks) {
    const [pa] = await actionsOf(t.id);
    assert.equal(pa.state, 'waiting');
    const item = await itemFor(t.id);
    assert.deepEqual(item.body.pending_action_ids, [pa.id]);
    assert.deepEqual(item.body.actions, [{ id: pa.id, action: 'mark_reviewed', label: 'mark applicants reviewed' }]);
    assert.equal(pa.needs_you_id, item.id);
  }
  assert.equal((await events(c.company, 'action.requested')).length, 2);

  // Approve both without any grant: blocked, one blocked_on_access for the pair.
  for (const t of tasks) await resolve(c, await itemFor(t.id), 'approve');
  for (const t of tasks) {
    assert.equal((await actionsOf(t.id))[0].state, 'blocked');
    assert.equal((await q('select block_reason, state from task where id = $1', [t.id])).rows[0].block_reason, 'access');
    assert.equal(await status(t.subject_ref), 'new');
  }
  assert.equal((await events(c.company, 'action.approved')).length, 2);
  const blocked = await events(c.company, 'task.blocked_on_access');
  assert.equal(blocked.length, 1, 'logged once per agent and action');
  assert.deepEqual({ ...blocked[0].details, task_type_id: undefined }, {
    agent_id: c.reader.id, agent_name: 'Applicant Reader', type: 'applicant_review', action: 'mark_reviewed',
    action_label: 'mark applicants reviewed', scope_label: 'Status only', days: m.config.keyring.default_days, task_type_id: undefined,
  });
  assert.equal((await m.trustState.trustState(c.company, null, {})).actions_blocked, 2);

  // The owner approves access: both blocked actions run, and the blocks lift.
  const g = await grant(c);
  assert.equal(g.done, 2);
  for (const t of tasks) {
    const [pa] = await actionsOf(t.id);
    assert.equal(pa.state, 'done');
    assert.equal(pa.grant_id, g.grant_id);
    assert.equal(await status(t.subject_ref), 'reviewed');
    assert.equal((await q('select block_reason from task where id = $1', [t.id])).rows[0].block_reason, null);
  }
  const executed = await events(c.company, 'action.executed');
  assert.equal(executed.length, 2);
  assert.equal(executed[0].details.grant_id, g.grant_id);
  const [created] = await events(c.company, 'grant.created');
  assert.equal(created.details.scope, 'Status only');
  assert.equal(created.details.days, 7);
  const { rows: [stored] } = await q('select credential from access_grant where id = $1', [g.grant_id]);
  assert.match(stored.credential, /^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
  assert.ok(!stored.credential.includes(WRITER), 'the login is stored encrypted');

  // With a live grant, approving runs the action at once.
  const [t3] = await runApplicantTasks(c, [refs[2]]);
  await resolve(c, await itemFor(t3.id), 'approve');
  assert.equal((await actionsOf(t3.id))[0].state, 'done');
  assert.equal(await status(refs[2]), 'reviewed');

  // Revoked: the next approved action blocks again and the access event is logged again.
  await m.keyring.revokeGrant({ companyId: c.company.id, memberId: c.owner.id, grantId: g.grant_id });
  const [t4] = await runApplicantTasks(c, takeApplicants(1));
  await resolve(c, await itemFor(t4.id), 'approve');
  assert.equal((await actionsOf(t4.id))[0].state, 'blocked');
  assert.equal((await events(c.company, 'task.blocked_on_access')).length, 2);
});

test('a request for another applicant fails closed, at request time and at run time', async () => {
  const c = await makeCompany({ rung: 'copilot' });
  await grant(c);
  const [a, b, other] = takeApplicants(3);
  fake.actions = () => [{ action: 'mark_reviewed', params: { applicant_id: other } }, { action: 'send_email', params: { to: 'x' } }];
  const [t1] = await runApplicantTasks(c, [a]);
  fake.actions = null;
  const pas = await actionsOf(t1.id);
  assert.deepEqual(pas.map((p) => p.state), ['failed', 'failed']);
  assert.deepEqual(pas[1].params, {}, 'unknown action params are not kept');
  assert.equal((await itemFor(t1.id)).body.pending_action_ids, undefined);
  assert.equal((await events(c.company, 'action.failed')).length, 2);

  // A waiting action whose params no longer match its task (tampered row) is refused when run.
  const [t2] = await runApplicantTasks(c, [b]);
  const [pa] = await actionsOf(t2.id);
  await q(`update pending_action set params = $2 where id = $1`, [pa.id, JSON.stringify({ applicant_id: other })]);
  await resolve(c, await itemFor(t2.id), 'approve');
  const [after] = await actionsOf(t2.id);
  assert.equal(after.state, 'failed');
  assert.match(after.error, /different applicant/);
  assert.equal(await status(other), 'new');
  assert.equal(await status(b), 'new');
  assert.equal(await status(a), 'new');
});

test('a grant that does not decrypt, or a refused login, fails the action instead of running it', async () => {
  const c = await makeCompany({ rung: 'copilot' });
  const g = await grant(c);
  const [r1, r2] = takeApplicants(2);
  const [t1] = await runApplicantTasks(c, [r1]);
  const { rows: [{ credential }] } = await q('select credential from access_grant where id = $1', [g.grant_id]);
  await q('update access_grant set credential = $2 where id = $1', [g.grant_id, credential.slice(0, -2) + (credential.endsWith('0') ? '11' : '00')]);
  await resolve(c, await itemFor(t1.id), 'approve');
  const [pa] = await actionsOf(t1.id);
  assert.equal(pa.state, 'failed');
  assert.match(pa.error, /could not be read/);
  assert.equal(await status(r1), 'new');

  // A grant holding a login that the database refuses: failed, and the error names no URL.
  const bad = new URL(process.env.SAMPLE_STATUS_URL);
  bad.password = 'wrong-password';
  await q('update access_grant set credential = $2 where id = $1', [g.grant_id, (await import('../server/flow/crypto.js')).encryptSecret(bad.toString())]);
  const [t2] = await runApplicantTasks(c, [r2]);
  await resolve(c, await itemFor(t2.id), 'approve');
  const [pa2] = await actionsOf(t2.id);
  assert.equal(pa2.state, 'failed');
  assert.match(pa2.error, /refused the grant's login/);
  assert.ok(!/postgres|127\.0\.0\.1|wrong-password/.test(JSON.stringify(await events(c.company, 'action.failed'))));
  assert.equal(await status(r2), 'new');
});

test('solo: every 5th result is sampled for review, the rest ship and act at once', async () => {
  const c = await makeCompany({ rung: 'solo' });
  await grant(c);
  const refs = takeApplicants(10);
  const tasks = await runApplicantTasks(c, refs);
  const sampled = tasks.map((t) => t.sampled);
  assert.deepEqual(sampled, [false, false, false, false, true, false, false, false, false, true]);
  for (const t of tasks) {
    const [pa] = await actionsOf(t.id);
    if (t.sampled) {
      assert.equal(t.state, 'needs_you');
      assert.equal(t.result_state, 'draft');
      assert.equal(pa.state, 'waiting', 'a sampled result waits like Co-pilot');
      assert.ok((await itemFor(t.id)).body.sampled);
      assert.equal(await status(t.subject_ref), 'new');
    } else {
      assert.equal(t.state, 'done');
      assert.equal(t.result_state, 'shipped');
      assert.equal(pa.state, 'done');
      assert.equal(await status(t.subject_ref), 'reviewed');
      assert.equal(await itemFor(t.id), undefined);
    }
  }
  assert.equal((await events(c.company, 'result.sampled')).length, 2);
  const shipped = await events(c.company, 'result.shipped');
  assert.equal(shipped.length, 8);
  assert.deepEqual(shipped[0].details, { agent_id: c.reader.id, type: 'applicant_review', rung: 'solo' });
  assert.equal((await q('select since_sample from trust where agent_id = $1', [c.reader.id])).rows[0].since_sample, 0);

  // Sending a sample back: its action is declined, and the agent drops to Co-pilot.
  await resolve(c, await itemFor(tasks[4].id), 'send_back', { note: 'Check the role line.' });
  assert.equal((await actionsOf(tasks[4].id))[0].state, 'declined');
  assert.equal((await events(c.company, 'action.declined')).length, 1);
  assert.equal(await status(tasks[4].subject_ref), 'new');
  const { rows: [tr] } = await q('select rung, streak from trust where agent_id = $1', [c.reader.id]);
  assert.deepEqual(tr, { rung: 'copilot', streak: 0 });
  const [dem] = await events(c.company, 'trust.demoted');
  assert.deepEqual(dem.details, { type: 'applicant_review', from: 'solo', to: 'copilot', reason: 'sent_back' });
});

test('silent: everything ships; without a grant actions block, and the grant later runs them', async () => {
  const c = await makeCompany({ rung: 'silent' });
  const refs = takeApplicants(2);
  const tasks = await runApplicantTasks(c, refs);
  assert.ok(tasks.every((t) => t.state === 'done' && t.result_state === 'shipped'));
  assert.equal((await q(`select count(*)::int as n from needs_you where company_id = $1`, [c.company.id])).rows[0].n, 0);
  for (const t of tasks) assert.equal((await actionsOf(t.id))[0].state, 'blocked');
  assert.equal((await events(c.company, 'task.blocked_on_access')).length, 1);
  const g = await grant(c, { tweak: { days: 90 } });
  assert.equal(g.days, m.config.keyring.max_days, 'tweak.days is capped');
  for (const r of refs) assert.equal(await status(r), 'reviewed');
  const { rows: [b] } = await q('select state from brief where id = $1', [tasks[0].brief_id]);
  assert.equal(b.state, 'completed');
  const { rows: msgs } = await q(`select body from message where company_id = $1 order by created_at`, [c.company.id]);
  assert.ok(msgs.some((x) => /2 shipped/.test(x.body)), 'the closing line does not claim nothing was sent');
});

test('demoted between a Solo run and the grant: its blocked action fails closed', async () => {
  const c = await makeCompany({ rung: 'solo' });
  const [t] = await runApplicantTasks(c, takeApplicants(1));
  assert.equal((await actionsOf(t.id))[0].state, 'blocked');
  await m.pool.tx((client) => m.trust.demote(client, { companyId: c.company.id, agentId: c.reader.id, taskTypeId: c.ar.id, reason: 'sent_back' }));
  await grant(c);
  const [pa] = await actionsOf(t.id);
  assert.equal(pa.state, 'failed');
  assert.match(pa.error, /no longer trusted/);
  assert.equal(await status(t.subject_ref), 'new');
});

test('promote via an accepted offer, stale offers refused, demote on edit and send back', async () => {
  const c = await makeCompany({ rung: 'shadow' });
  const offer = (from, to) => ({ id: null, subject: { agent_id: c.reader.id, task_type_id: c.ar.id, type: 'applicant_review', from, to } });
  const promote = (o) => m.pool.tx((client) => m.trust.promote(client, { company: c.company, offer: o, tweak: null, memberId: c.owner.id }));
  await q('update trust set streak = 5 where agent_id = $1', [c.reader.id]);
  assert.deepEqual(await promote(offer('shadow', 'copilot')), { from: 'shadow', to: 'copilot' });
  let { rows: [tr] } = await q('select * from trust where agent_id = $1', [c.reader.id]);
  assert.equal(tr.rung, 'copilot');
  assert.equal(tr.streak, 0);
  assert.ok(tr.promoted_at);
  const [p] = await events(c.company, 'trust.promoted');
  assert.deepEqual(p.details, { type: 'applicant_review', from: 'shadow', to: 'copilot' });
  assert.equal(p.actor_type, 'member');
  assert.equal(p.subject_id, c.reader.id);
  await assert.rejects(promote(offer('shadow', 'copilot')), (err) => err.status === 409);
  await promote(offer('copilot', 'solo'));
  await promote(offer('solo', 'silent'));
  await assert.rejects(promote(offer('silent', null)), (err) => err.status === 409);

  // approve_edited is a miss: silent -> solo, lesson says what changed.
  await q(`update trust set rung = 'copilot' where agent_id = $1`, [c.reader.id]);
  const [t] = await runApplicantTasks(c, takeApplicants(1));
  await resolve(c, await itemFor(t.id), 'approve_edited', { edited_result: { ...t.result, headline: 'Edited' } });
  ({ rows: [tr] } = await q('select rung, streak from trust where agent_id = $1', [c.reader.id]));
  assert.equal(tr.rung, 'shadow');
  const dem = await events(c.company, 'trust.demoted');
  assert.deepEqual(dem.at(-1).details, { type: 'applicant_review', from: 'copilot', to: 'shadow', reason: 'approved_edited' });
  assert.equal((await actionsOf(t.id))[0].state, 'declined');
  const { rows: [a] } = await q('select lessons from agent where id = $1', [c.reader.id]);
  assert.deepEqual(a.lessons, ['The owner edited your draft on applicant review: changed headline.']);

  // At Shadow a miss resets the streak but there is no rung lower, so no demotion event.
  const [t2] = await runApplicantTasks(c, takeApplicants(1));
  await resolve(c, await itemFor(t2.id), 'send_back', { note: 'Quote the form.' });
  assert.equal((await events(c.company, 'trust.demoted')).length, dem.length);
});

test('lessons: notes are kept (last 10) and passed to the next run', async () => {
  const c = await makeCompany({ rung: 'shadow' });
  for (let i = 1; i <= 11; i++) await m.pool.tx((client) => m.trust.addLesson(client, c.reader.id, `Lesson ${i}`));
  const [t] = await runApplicantTasks(c, takeApplicants(1));
  assert.equal(fake.jobs.at(-1).input.lessons.length, 10);
  assert.equal(fake.jobs.at(-1).input.lessons[0], 'Lesson 2');
  await resolve(c, await itemFor(t.id), 'send_back', { note: '  Say where the revenue number came from.  ' });
  const { rows: [a] } = await q('select lessons from agent where id = $1', [c.reader.id]);
  assert.equal(a.lessons.length, 10);
  assert.equal(a.lessons[0], 'Lesson 3');
  assert.equal(a.lessons[9], 'Say where the revenue number came from.');
});

test('expireGrants logs once, wipes the credential, and the grant stops working', async () => {
  const c = await makeCompany({ rung: 'copilot' });
  const g = await grant(c, { days: 1 });
  try {
    m.clock.setOffset(2 * 86_400_000);
    assert.equal(await m.keyring.expireGrants(c.company), 1);
    assert.equal(await m.keyring.expireGrants(c.company), 0);
    const ev = await events(c.company, 'grant.expired');
    assert.equal(ev.length, 1);
    assert.deepEqual(ev[0].details, { grant_id: g.grant_id, action: 'mark_reviewed' });
    assert.equal((await q('select credential from access_grant where id = $1', [g.grant_id])).rows[0].credential, '');
    const live = await m.pool.tx((client) => m.actions.findLiveGrant(client, {
      companyId: c.company.id, agentId: c.reader.id, action: 'mark_reviewed', taskTypeId: c.ar.id }));
    assert.equal(live, null);
    const [t] = await runApplicantTasks(c, takeApplicants(1));
    await resolve(c, await itemFor(t.id), 'approve');
    assert.equal((await actionsOf(t.id))[0].state, 'blocked');
  } finally {
    m.clock.setOffset(0);
  }
});

test('keyring API: locked until unlocked, never returns the credential, revoke once', async () => {
  const { createApp } = await import('../server/app.js');
  const hs = await m.company.getCompany();
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const setup = await fetch(origin + '/api/setup', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-nightshift': '1' },
      body: JSON.stringify({ name: 'Sam', password: 'correct horse' }),
    });
    assert.equal(setup.status, 201);
    const cookie = setup.headers.get('set-cookie').split(';')[0];
    const call = (method, p) => fetch(origin + p, { method, headers: { cookie, 'x-nightshift': '1' } });

    assert.equal((await call('GET', '/api/keyring')).status, 403);
    let state = await (await call('GET', '/api/state')).json();
    assert.equal(state.keyring, null);
    assert.equal(state.actions_blocked, 0);

    const { rows: [reader] } = await q(`select * from agent where company_id = $1 and playbook = 'applicant-review'`, [hs.id]);
    const ar = await m.company.getTaskType(hs.id, 'applicant_review');
    const { rows: [owner] } = await q(`select * from member where company_id = $1`, [hs.id]);
    const g = await grant({ company: hs, reader, ar, owner });
    await q(`update module_state set status = 'unlocked' where company_id = $1 and module = 'keyring'`, [hs.id]);

    const res = await call('GET', '/api/keyring');
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(!text.includes('credential') && !text.includes('v1:'), 'no credential in the response');
    const { grants } = JSON.parse(text);
    assert.equal(grants.length, 1);
    assert.equal(grants[0].status, 'active');
    assert.equal(grants[0].action_label, 'mark applicants reviewed');
    assert.equal(grants[0].scope, 'Status only');
    assert.equal(grants[0].agent_name, reader.name);
    state = await (await call('GET', '/api/state')).json();
    assert.equal(state.keyring.grants[0].id, g.grant_id);
    assert.ok(!JSON.stringify(state).includes('v1:'));

    assert.equal((await call('POST', `/api/keyring/${g.grant_id}/revoke`)).status, 200);
    assert.equal((await call('POST', `/api/keyring/${g.grant_id}/revoke`)).status, 409);
    assert.equal((await call('POST', `/api/keyring/${crypto.randomUUID()}/revoke`)).status, 404);
    const after = await (await call('GET', '/api/keyring')).json();
    assert.equal(after.grants[0].status, 'revoked');
    const [rev] = await events(hs, 'grant.revoked');
    assert.deepEqual(rev.details, { grant_id: g.grant_id, action: 'mark_reviewed' });
    assert.equal(rev.actor_type, 'member');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('pollStanding adds tasks only for new applicants with no task, read through the read-only pool', async () => {
  const c = await makeCompany({ rung: 'shadow' });
  // Not standing yet: nothing happens.
  assert.equal(await m.standing.pollStanding(c.company), 0);
  const { rows: [brief] } = await q(
    `insert into brief (company_id, task_type_id, state, goal, confirmed_at, worker_agent_id, standing)
     values ($1, $2, 'completed', 'g', now(), $3, true) returning *`, [c.company.id, c.ar.id, c.reader.id]);
  const { rows: fresh } = await sampleAdmin.query(`select id from applicant where status = 'new' order by submitted_at, id`);
  // One of them already has a task in this company.
  await q(`insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, state)
           values ($1, $2, $3, $4, $5, 'done')`, [c.company.id, brief.id, c.ar.id, c.reader.id, fresh[0].id]);
  const before = (await sampleAdmin.query('select id, status from applicant order by id')).rows;

  const expected = Math.min(fresh.length - 1, m.config.applicant_review.max_applicants_per_brief);
  assert.ok(expected > 0);
  assert.equal(await m.standing.pollStanding(c.company), expected);
  await m.queue.queueIdle(c.company.id);
  // The rest come on the next poll; a third poll finds nothing left.
  assert.equal(await m.standing.pollStanding(c.company), Math.min(fresh.length - 1 - expected, m.config.applicant_review.max_applicants_per_brief));
  await m.queue.queueIdle(c.company.id);
  if (fresh.length - 1 <= 2 * m.config.applicant_review.max_applicants_per_brief) assert.equal(await m.standing.pollStanding(c.company), 0);
  await m.queue.queueIdle(c.company.id);

  const { rows: tasks } = await q('select subject_ref from task where company_id = $1', [c.company.id]);
  assert.equal(new Set(tasks.map((t) => t.subject_ref)).size, tasks.length, 'never two tasks for one applicant');
  const handed = await events(c.company, 'task.handed_off');
  assert.ok(handed.length >= expected);
  assert.deepEqual(handed[0].details, { type: 'applicant_review', agent_id: c.reader.id, standing: true });
  assert.equal(handed[0].actor_type, 'system');
  assert.equal((await events(c.company, 'task.created')).length, handed.length);
  assert.deepEqual((await sampleAdmin.query('select id, status from applicant order by id')).rows, before, 'the sample database was not written');

  // The pool it reads through cannot write.
  await assert.rejects(m.pool.samplePool().query(`update applicant set status = 'reviewed' where id = $1`, [fresh[0].id]), /permission denied|read-only/);
});

test('general_draft: a Load Map task runs end to end on the Drafter', async () => {
  const c = await makeCompany();
  const now = new Date();
  const { rows: [item] } = await q(
    `insert into load_item (company_id, title, detail, bucket, type_key, type_label, source, state, created_at, updated_at)
     values ($1, 'Member follow-ups', 'Write to new members after their first call.', 'hand_off', 'general', 'General drafting', 'owner', 'handed_off', $2, $2)
     returning *`, [c.company.id, now]);
  const { rows: [brief] } = await q(
    `insert into brief (company_id, task_type_id, state, goal, done_looks_like, confirmed_at, worker_agent_id, load_item_id)
     values ($1, $2, 'confirmed', 'Draft follow-ups', 'One draft', now(), $3, $4) returning *`, [c.company.id, c.gen.id, c.drafter.id, item.id]);
  const mk = async () => (await q(
    `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label)
     values ($1, $2, $3, $4, $5, $6) returning *`, [c.company.id, brief.id, c.gen.id, c.drafter.id, item.id, item.title])).rows[0];
  await q(`update agent set lessons = '["Keep it short."]' where id = $1`, [c.drafter.id]);

  const task = await mk();
  await m.queue.kickQueue(c.company.id);
  await m.queue.queueIdle(c.company.id);
  const job = fake.jobs.at(-1);
  assert.equal(job.purpose, 'general_draft');
  assert.equal(job.rung, 'shadow');
  assert.equal(job.agent.id, c.drafter.id);
  assert.deepEqual(job.input.item, { title: 'Member follow-ups', detail: 'Write to new members after their first call.' });
  assert.equal(job.input.brief.goal, 'Draft follow-ups');
  assert.equal(job.input.worker_name, 'Drafter');
  assert.deepEqual(job.input.lessons, ['Keep it short.']);
  assert.ok(job.input.sample_dir.endsWith('highsignal'));
  assert.equal(job.input.web_search, m.config.general_draft.web_search);
  assert.equal(job.input.max_web_searches, m.config.general_draft.max_web_searches);
  assert.equal(job.max_turns, m.config.general_draft.max_turns);

  const { rows: [t] } = await q('select * from task where id = $1', [task.id]);
  assert.equal(t.state, 'needs_you');
  assert.equal(t.result.title, 'Draft for Member follow-ups');
  const it = await itemFor(task.id);
  assert.equal(it.title, 'Draft: Member follow-ups');
  assert.equal(it.body.load_item_id, item.id);
  const shown = await m.inbox.getInboxItem(c.company.id, it.id);
  assert.equal(shown.task.rung, 'shadow');
  assert.deepEqual(shown.actions, []);

  await assert.rejects(resolve(c, it, 'approve_edited', { edited_result: { ...t.result, draft: '' } }), (err) => err.status === 400);
  await resolve(c, it, 'approve_edited', { edited_result: { ...t.result, draft: 'Hi, welcome aboard.' } });
  const [ev] = await events(c.company, 'result.approved_edited');
  assert.deepEqual(ev.details, { agent_id: c.drafter.id, type: 'general' });
  const { rows: [a] } = await q('select lessons from agent where id = $1', [c.drafter.id]);
  assert.equal(a.lessons.at(-1), 'The owner edited your draft on general drafting: changed draft.');

  // A draft with the wrong shape is never stored.
  fake.structured = () => ({ title: 'x' });
  const bad = await mk();
  await m.queue.kickQueue(c.company.id);
  await m.queue.queueIdle(c.company.id);
  fake.structured = null;
  const { rows: [b] } = await q('select * from task where id = $1', [bad.id]);
  assert.equal(b.state, 'failed');
  assert.equal(b.result, null);
  const { rows: [err] } = await q(`select * from needs_you where task_id = $1`, [bad.id]);
  assert.equal(err.kind, 'agent_error');
  assert.equal(err.title, 'Could not finish the draft: Member follow-ups');
});

test('a sign-in failure still stops the queue and asks, at any rung', async () => {
  const c = await makeCompany({ rung: 'copilot' });
  fake.error = 'auth';
  try {
    const [t] = await runApplicantTasks(c, takeApplicants(1));
    assert.equal(t.state, 'queued');
    const { rows } = await q(`select body from needs_you where company_id = $1 and kind = 'agent_error'`, [c.company.id]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].body.code, 'auth');
    assert.equal((await actionsOf(t.id)).length, 0);
  } finally {
    fake.error = null;
  }
});

test('spend: "today" follows the fake clock', async () => {
  const c = await makeCompany();
  const spent = (usd) => m.log.logEvent({
    company_id: c.company.id, actor_type: 'agent', actor_id: c.reader.id, kind: 'agent.run.finished',
    details: { run_id: crypto.randomUUID(), purpose: 'test' }, model: 'm', tokens_in: 1, tokens_out: 1, cost_usd: usd,
  });
  try {
    await spent(4);
    assert.equal((await m.spend.spendToday(c.company, c.reader.id)).agent_usd, 4);
    m.clock.setOffset(2 * 86_400_000);
    const s = await m.spend.spendToday(c.company, c.reader.id);
    assert.equal(s.agent_usd, 0, 'two days later is a new day');
    assert.equal(s.since.toISOString(), m.spend.localMidnight('America/Toronto', m.clock.now()).toISOString());
    await spent(1.5);
    assert.equal((await m.spend.checkSpend(c.company, c.reader)).agent_today_usd, 1.5);
  } finally {
    m.clock.setOffset(0);
  }
});
