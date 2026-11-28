// Spend caps: today's spend, cap hits, raises, the single spend_cap item, and per-run budgets.
// Each cap scenario gets its own company row, because the event log is append-only and
// spend from one scenario must not leak into the next.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createTestDb } from './helpers/testdb.js';

let db;
let pool, query, closePools, logEvent, config;
let spend, runs, queue, inbox, company, background;

before(async () => {
  db = await createTestDb();
  ({ query, closePools } = await import('../server/db/pool.js'));
  pool = await import('../server/db/pool.js');
  ({ logEvent } = await import('../server/events/log.js'));
  ({ config } = await import('../server/config.js'));
  spend = await import('../server/flow/spend.js');
  runs = await import('../server/flow/runs.js');
  queue = await import('../server/flow/queue.js');
  inbox = await import('../server/flow/inbox.js');
  company = await import('../server/flow/company.js');
  background = await import('../server/flow/background.js');
});

after(async () => {
  runs.setRunner(null);
  await background.settled();
  await closePools();
  // pg's pool.end() resolves before the sockets are fully closed; dropping the database
  // "with (force)" in that gap kills a live connection and surfaces as an uncaught error.
  await new Promise((r) => setTimeout(r, 250));
  await db.drop();
});

/** A throwaway company with a chief, the applicant worker, and one agent with no configured cap. */
async function makeCompany() {
  const slug = 'spend-' + crypto.randomBytes(4).toString('hex');
  const { rows: [c] } = await query(
    `insert into company (name, slug, timezone) values ($1, $2, 'America/Toronto') returning *`, ['Test ' + slug, slug]);
  const agent = async (kind, playbook, name) => (await query(
    `insert into agent (company_id, kind, name, playbook, model) values ($1, $2, $3, $4, 'test-model') returning *`,
    [c.id, kind, name, playbook])).rows[0];
  return {
    company: c,
    chief: await agent('chief', 'chief', 'Nova'),
    worker: await agent('worker', 'applicant-review', 'Applicant Reader'),
    other: await agent('worker', 'uncapped-test', 'Other'),
  };
}

const spent = (c, agent, cost_usd) => logEvent({
  company_id: c.id, actor_type: 'agent', actor_id: agent.id, kind: 'agent.run.finished',
  details: { run_id: crypto.randomUUID(), purpose: 'test' }, model: 'test-model', tokens_in: 1, tokens_out: 1, cost_usd,
});

test('local midnight follows the company timezone, including a DST day', () => {
  // 03:00 UTC on Nov 28 is 22:00 on Nov 27 in Toronto (EST, UTC-5).
  assert.equal(spend.localMidnight('America/Toronto', new Date('2026-11-28T03:00:00Z')).toISOString(), '2026-11-27T05:00:00.000Z');
  // Clocks spring forward on Mar 8 2026. Midnight was still EST (05:00Z) though it is EDT by the afternoon.
  assert.equal(spend.localMidnight('America/Toronto', new Date('2026-03-08T18:00:00Z')).toISOString(), '2026-03-08T05:00:00.000Z');
  assert.equal(spend.localMidnight('UTC', new Date('2026-11-28T13:14:15Z')).toISOString(), '2026-11-28T00:00:00.000Z');
  assert.equal(spend.localMidnight('Not/AZone', new Date('2026-11-28T13:14:15Z')).toISOString(), '2026-11-28T00:00:00.000Z');
});

test('cap not hit: run allowed, budget is the per-run max', async () => {
  const { company: c, worker } = await makeCompany();
  const check = await spend.checkSpend(c, worker);
  assert.equal(check.blocked, false);
  assert.equal(check.max_budget_usd, config.spend.per_run_max_usd);
  assert.equal(check.company_cap_usd, config.spend.company_daily_cap_usd);
  assert.equal(check.agent_cap_usd, config.agents['applicant-review'].daily_cap_usd);
});

test('agent cap hit', async () => {
  const { company: c, worker } = await makeCompany();
  await spent(c, worker, 5);
  const check = await spend.checkSpend(c, worker);
  assert.equal(check.blocked, true);
  assert.equal(check.scope, 'agent');
  assert.equal(check.today_usd, 5);
  assert.equal(check.cap_usd, 5);
  assert.equal(check.max_budget_usd, 0);
});

test('company cap hit while the agent is under its own cap', async () => {
  const { company: c, chief, worker, other } = await makeCompany();
  await spent(c, chief, 4.9);
  await spent(c, other, 1.0);
  await spent(c, worker, 4.2);
  const check = await spend.checkSpend(c, worker);
  assert.equal(check.blocked, true);
  assert.equal(check.scope, 'company');
  assert.equal(check.today_usd, 10.1);
  assert.equal(check.cap_usd, 10);
});

test('a raise lifts the company cap and every agent cap for today', async () => {
  const { company: c, worker } = await makeCompany();
  await spent(c, worker, 5);
  assert.equal((await spend.checkSpend(c, worker)).blocked, true);
  await logEvent({ company_id: c.id, actor_type: 'member', kind: 'spend.cap_raised', details: { amount_usd: config.spend.raise_step_usd } });
  const check = await spend.checkSpend(c, worker);
  assert.equal(check.blocked, false);
  assert.equal(check.agent_cap_usd, 5 + config.spend.raise_step_usd);
  assert.equal(check.company_cap_usd, 10 + config.spend.raise_step_usd);
  assert.deepEqual(await spend.companySpend(c), { today_usd: 5, cap_usd: 10 + config.spend.raise_step_usd });
});

test('per-run max_budget_usd is the minimum of per-run max, agent remaining, company remaining', async () => {
  // Agent remaining is smallest: 5 - 4.2 = 0.8.
  let s = await makeCompany();
  await spent(s.company, s.worker, 4.2);
  assert.equal((await spend.checkSpend(s.company, s.worker)).max_budget_usd, 0.8);

  // Company remaining is smallest: 10 - (3 + 4.95 + 1.6) = 0.45, agent has 2 left.
  s = await makeCompany();
  await spent(s.company, s.worker, 3);
  await spent(s.company, s.chief, 4.95);
  await spent(s.company, s.other, 1.6);
  assert.equal((await spend.checkSpend(s.company, s.worker)).max_budget_usd, 0.45);

  // Per-run max is smallest.
  s = await makeCompany();
  await spent(s.company, s.worker, 1);
  assert.equal((await spend.checkSpend(s.company, s.worker)).max_budget_usd, 1.5);
});

test('only one spend_cap item is open at a time; every hit is still logged', async () => {
  const { company: c, worker } = await makeCompany();
  await spent(c, worker, 6);
  const check = await spend.checkSpend(c, worker);
  const a = await spend.recordCapHit({ company: c, agent: worker, check });
  const b = await spend.recordCapHit({ company: c, agent: worker, check });
  assert.equal(a.id, b.id);
  const { rows: items } = await query(`select * from needs_you where company_id = $1 and kind = 'spend_cap'`, [c.id]);
  assert.equal(items.length, 1);
  assert.equal(items[0].state, 'open');
  const { rows: hits } = await query(`select details from event where company_id = $1 and kind = 'spend.cap_hit'`, [c.id]);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].details.scope, 'agent');
  assert.equal(hits[0].details.agent_id, worker.id);
});

test('blocked tasks resume after raise_cap, and runs get the right budget', async () => {
  const jobs = [];
  runs.setRunner(async (job) => {
    jobs.push(job);
    return {
      ok: true, run_id: job.run_id, simulated: true, text: '', error: null, tool_calls: [], api_key_source: null,
      usage: { model: job.agent.model, tokens_in: 10, tokens_out: 10, tokens_cache_read: 0, tokens_cache_write: 0, cost_usd: 0.01, web_searches: 0, num_turns: 1, duration_ms: 1 },
      structured: {
        applicant_id: job.input.applicant_id, headline: 'h', summary: 's',
        rule_checks: ['revenue', 'role', 'track_record'].map((rule) => ({ rule, status: 'unclear', evidence: '', note: '' })),
        unverified: [], questions: [], web_checks: [], sources: ['application record'],
      },
    };
  });

  // The seeded High Signal company: give it an owner, a thread and a confirmed brief with two tasks.
  // Applicant review runs only for the High Signal template, which setup would have set.
  await query(`update company set template = 'highsignal', web_search = true where slug = 'high-signal'`);
  const hs = await company.getCompany();
  const { chief, worker } = await company.getAgents(hs.id);
  const tt = await company.getTaskType(hs.id, 'applicant_review');
  const { rows: [owner] } = await query(
    `insert into member (company_id, name, role, password_hash) values ($1, 'Owner', 'owner', 'x') returning *`, [hs.id]);
  await pool.tx((client) => company.ensureThread(client, { companyId: hs.id, ownerId: owner.id, chiefId: chief.id }));
  const { rows: [brief] } = await query(
    `insert into brief (company_id, task_type_id, state, goal, confirmed_at) values ($1, $2, 'confirmed', 'g', now()) returning *`,
    [hs.id, tt.id]);
  for (const [i, ref] of ['app-1001', 'app-1002'].entries()) {
    await query(
      `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label, created_at)
       values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))`,
      [hs.id, brief.id, tt.id, worker.id, ref, ref, i]);
  }
  await spent(hs, worker, 5);

  await queue.kickQueue(hs.id);
  assert.equal(jobs.length, 0, 'no run may start over the cap');
  let { rows: tasks } = await query('select subject_ref, state from task where brief_id = $1 order by created_at', [brief.id]);
  assert.deepEqual(tasks.map((t) => t.state), ['blocked', 'queued']);
  const { rows: [item] } = await query(`select * from needs_you where company_id = $1 and kind = 'spend_cap' and state = 'open'`, [hs.id]);
  assert.ok(item, 'a spend_cap item is open');

  await inbox.resolveItem({ companyId: hs.id, memberId: owner.id, itemId: item.id, action: 'raise_cap' });
  await queue.queueIdle(hs.id);

  ({ rows: tasks } = await query('select state from task where brief_id = $1 order by created_at', [brief.id]));
  assert.deepEqual(tasks.map((t) => t.state), ['needs_you', 'needs_you']);
  assert.equal(jobs.length, 2);
  // After the raise: agent has 10 - 5 = 5 left, company 15 - 5 = 10, per run 1.5.
  assert.equal(jobs[0].max_budget_usd, 1.5);
  const { rows: raised } = await query(`select details from event where company_id = $1 and kind = 'spend.cap_raised'`, [hs.id]);
  assert.deepEqual(raised.map((r) => r.details), [{ amount_usd: config.spend.raise_step_usd }]);
  const { rows: [b] } = await query('select state from brief where id = $1', [brief.id]);
  assert.equal(b.state, 'completed');
});
