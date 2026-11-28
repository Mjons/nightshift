// The first boss: one afternoon offline. The owner starts it; the ticker ends it at ends_at and
// writes a report from the log of that window. "Cleared" means the owner really stayed away:
// no member activity in the window apart from signing in or out.
import { query, tx } from '../db/pool.js';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { now as clockNow } from '../clock.js';
import { postMessage } from '../flow/company.js';
import { conflict } from '../routes/http.js';

const HOUR_MS = 3_600_000;
export const GO_LINE = "Go. I'll keep the list.";

export function bossShape(b) {
  if (!b) return null;
  const { id, kind, state, started_at, ends_at, ended_at, report } = b;
  return { id, kind, state, started_at, ends_at, ended_at, report: report || null };
}

const lockBoss = (client, companyId) =>
  client.query('select pg_advisory_xact_lock(hashtext($1))', ['boss:' + companyId]);

async function chiefId(client, companyId) {
  const { rows } = await client.query(`select id from agent where company_id = $1 and kind = 'chief'`, [companyId]);
  return rows[0]?.id || null;
}

async function say(client, companyId, body) {
  const id = await chiefId(client, companyId);
  const { rows } = await client.query('select 1 from thread where company_id = $1 limit 1', [companyId]);
  if (!rows.length) return;
  await postMessage(client, { companyId, authorType: 'agent', authorId: id, body });
}

/** -> { running, cleared, unlocked } for the company. */
export async function bossStatus(companyId, client) {
  const run = client ? client.query.bind(client) : query;
  const { rows: [r] } = await run(
    `select
       exists (select 1 from boss where company_id = $1 and state = 'running') as running,
       exists (select 1 from boss where company_id = $1 and state = 'cleared') as cleared,
       exists (select 1 from module_state where company_id = $1 and module = 'scoreboard' and status = 'unlocked') as unlocked`,
    [companyId]);
  return r;
}

/** A boss can start once the Scoreboard is unlocked, until one is cleared, and never two at once. */
export const bossAvailable = (s) => Boolean(s.unlocked && !s.cleared && !s.running);

export async function latestBoss(companyId) {
  const { rows } = await query(
    'select * from boss where company_id = $1 order by started_at desc, created_at desc limit 1', [companyId]);
  return rows[0] || null;
}

export async function startBoss({ companyId, memberId }) {
  return tx(async (client) => {
    await lockBoss(client, companyId);
    const s = await bossStatus(companyId, client);
    if (s.running) throw conflict('boss_running', 'An afternoon offline is already running.');
    if (!bossAvailable(s)) throw conflict('boss_unavailable', 'There is no boss to start right now.');
    const now = clockNow();
    const hours = Number(config.boss?.afternoon_hours) || 4;
    const endsAt = new Date(now.getTime() + hours * HOUR_MS);
    const { rows: [boss] } = await client.query(
      `insert into boss (company_id, kind, state, started_at, ends_at, created_at)
       values ($1, 'afternoon', 'running', $2, $3, $2) returning *`,
      [companyId, now, endsAt]);
    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'boss.started', subject_type: 'boss', subject_id: boss.id,
      details: { boss_id: boss.id, kind: boss.kind, ends_at: endsAt.toISOString() },
    }, client);
    await say(client, companyId, GO_LINE);
    return boss;
  });
}

/**
 * Builds the report for (from, to] from the log.
 * -> { report: { shipped, stalled, waited }, memberActive }
 */
export async function bossReport(client, { companyId, from, to }) {
  const { rows: events } = await client.query(
    `select e.id, e.kind, e.actor_type, e.subject_id, e.details, t.subject_label
       from event e left join task t on t.id = e.subject_id and e.subject_type = 'task'
      where e.company_id = $1 and e.ts > $2 and e.ts <= $3
      order by e.id`,
    [companyId, from, to]);

  const shipped = new Map();
  const stalled = new Map();
  const opened = [];
  let memberActive = false;
  for (const e of events) {
    const det = e.details || {};
    if (e.actor_type === 'member' && !['session.login', 'session.logout'].includes(e.kind)
        && !e.kind.startsWith('boss.')) {
      memberActive = true;
    }
    if (e.kind === 'task.finished' || e.kind === 'result.shipped') {
      shipped.set(e.subject_id, { task_id: e.subject_id, label: e.subject_label || '' });
    } else if (e.kind === 'task.failed') {
      stalled.set(e.subject_id, { task_id: e.subject_id, label: e.subject_label || '', why: 'The run failed.' });
    } else if (e.kind === 'task.blocked_on_access') {
      stalled.set(e.subject_id, {
        task_id: e.subject_id, label: e.subject_label || '',
        why: `Waiting for access to ${det.action_label || det.action || 'an action'}.`,
      });
    } else if (e.kind === 'spend.cap_hit' && det.task_id) {
      stalled.set(det.task_id, { task_id: det.task_id, label: null, why: 'The daily spend cap was reached.' });
    } else if (e.kind === 'needs_you.opened' && e.subject_id) {
      opened.push(e.subject_id);
    }
  }
  // A task that failed and then finished on retry shipped; only an access block (the work is
  // done, the action is not) stays on the stalled list next to it.
  for (const [id, s] of stalled) {
    if (shipped.has(id) && !s.why.startsWith('Waiting for access')) stalled.delete(id);
  }
  const missing = [...stalled.values()].filter((s) => s.label === null).map((s) => s.task_id);
  if (missing.length) {
    const { rows } = await client.query(
      'select id, subject_label from task where company_id = $1 and id = any($2)', [companyId, missing]);
    for (const r of rows) stalled.get(r.id).label = r.subject_label || '';
  }
  // Everything still waiting on the owner when the afternoon ends, including items that were
  // already open when they left: that is the honest answer to "what waited for you".
  const { rows: waitingRows } = await client.query(
    `select id, title from needs_you
      where company_id = $1 and state = 'open' and created_at <= $2 order by created_at`,
    [companyId, to]);
  const waited = waitingRows.map((r) => ({ needs_you_id: r.id, title: r.title }));
  void opened;
  return {
    report: {
      shipped: [...shipped.values()],
      stalled: [...stalled.values()].map((s) => ({ ...s, label: s.label || '' })),
      waited,
    },
    memberActive,
  };
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

export function endLine(state, report) {
  const counts = `${plural(report.shipped.length, 'task', 'tasks')} shipped, ${report.stalled.length} stalled, `
    + `${report.waited.length} waiting for you.`;
  if (state === 'cleared') return `Afternoon cleared. ${counts}`;
  if (state === 'ended_early') return `Afternoon ended early. ${counts}`;
  return `Afternoon over, with a few check-ins. ${counts}`;
}

async function finish(client, { boss, state, to, memberId }) {
  const { report, memberActive } = await bossReport(client, { companyId: boss.company_id, from: boss.started_at, to });
  const final = state || (memberActive ? 'interrupted' : 'cleared');
  const now = clockNow();
  const { rows: [ended] } = await client.query(
    `update boss set state = $2, ended_at = $3, report = $4 where id = $1 returning *`,
    [boss.id, final, now, JSON.stringify(report)]);
  await logEvent({
    company_id: boss.company_id, actor_type: memberId ? 'member' : 'system', actor_id: memberId || null,
    kind: 'boss.ended', subject_type: 'boss', subject_id: boss.id,
    details: {
      boss_id: boss.id, state: final,
      shipped: report.shipped.length, stalled: report.stalled.length, waited: report.waited.length,
    },
  }, client);
  await say(client, boss.company_id, endLine(final, report));
  return ended;
}

/** The owner ends the running boss early. 409 when none is running. */
export async function endBossEarly({ companyId, memberId }) {
  return tx(async (client) => {
    await lockBoss(client, companyId);
    const { rows: [boss] } = await client.query(
      `select * from boss where company_id = $1 and state = 'running' for update`, [companyId]);
    if (!boss) throw conflict('no_boss', 'No afternoon offline is running.');
    return finish(client, { boss, state: 'ended_early', to: clockNow(), memberId });
  });
}

/** Ticker step: end every running boss whose time is up. -> number ended. */
export async function endDueBosses(company) {
  return tx(async (client) => {
    await lockBoss(client, company.id);
    const { rows } = await client.query(
      `select * from boss where company_id = $1 and state = 'running' and ends_at <= $2 for update`,
      [company.id, clockNow()]);
    // The window closes at ends_at, not at the tick that noticed it.
    for (const boss of rows) await finish(client, { boss, to: boss.ends_at });
    return rows.length;
  });
}
