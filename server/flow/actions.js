// Outward actions. An agent never holds a credential and never writes: its action tool only asks,
// and the request arrives here as { action, params } in the run's result. The server stores it as
// a pending_action and performs it later, itself, with a Keyring grant the owner approved.
//
// Every step fails closed:
//   - Shadow cannot request anything. A request from a Shadow run is dropped and logged as denied.
//   - Only known actions, only for their task type, only for the task's own subject.
//   - Nothing runs without the owner's approval (Co-pilot, or a Solo sample) or a Solo/Silent rung
//     that still holds when the action runs.
//   - Nothing runs without a live grant for that agent, action and task type. No grant: blocked.
//   - A grant that does not decrypt, a login that is refused, or any database error: failed.
// The decrypted connection string lives only inside runMarkReviewed and is never logged.
import pg from 'pg';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { now } from '../clock.js';
import { decryptSecret, KeyringError } from './crypto.js';
import { usesSampleData } from './company.js';

export const RUNGS = Object.freeze(['shadow', 'copilot', 'solo', 'silent']);
const ACTING_RUNGS = new Set(['copilot', 'solo', 'silent']);
const SHIPPING_RUNGS = new Set(['solo', 'silent']);

/** Every outward action Phase 1 knows. Anything else an agent asks for is refused. */
export const ACTION_TYPES = Object.freeze({
  mark_reviewed: Object.freeze({
    label: 'mark applicants reviewed',
    scope_label: 'Status only',
    tool: 'mcp__highsignal__request_mark_reviewed',
    task_type: 'applicant_review',
    // It changes the sample applications database, which only the High Signal sample has.
    highsignal_only: true,
  }),
});

/** The definition of a known action, or null. Own keys only, so 'constructor' and friends are unknown. */
export const actionDef = (action) => (typeof action === 'string' && Object.hasOwn(ACTION_TYPES, action) ? ACTION_TYPES[action] : null);

export const actionLabel = (action) => actionDef(action)?.label || String(action || '');

// One page has one applicant, so one mark. A few spare slots cost nothing; a flood is refused.
const MAX_ACTIONS_PER_RUN = 5;
const DB_TIMEOUT_MS = 5000;

class ActionError extends Error {}

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

const NOT_THIS_COMPANY = 'That action is only part of the High Signal sample, so it was not run.';

/** False when the action is tied to the High Signal sample and this company is not that. */
async function allowedHere(action, company, client) {
  const def = actionDef(action);
  if (!def?.highsignal_only) return true;
  return usesSampleData(company, client);
}
const shortStr = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');

/** Keeps only the params an action defines, as short strings. Unknown actions keep nothing. */
function cleanParams(action, params) {
  if (action === 'mark_reviewed') {
    const id = isObj(params) && typeof params.applicant_id === 'string' ? params.applicant_id.slice(0, 100) : null;
    return { applicant_id: id };
  }
  return {};
}

function summaryOf(action, params) {
  if (action === 'mark_reviewed') return `Mark ${params.applicant_id || 'an applicant'} reviewed`;
  return `Unknown action: ${shortStr(action, 60) || 'none'}`;
}

/** -> null when the request fits this task, else one plain sentence saying why it does not. */
export function checkRequest(action, params, { typeKey, subjectRef }) {
  const def = actionDef(action);
  if (!def) return 'Nightshift does not know that action, so it was not run.';
  if (typeKey !== def.task_type) return 'That action is only allowed on applicant review tasks.';
  if (action === 'mark_reviewed') {
    if (!isObj(params) || typeof params.applicant_id !== 'string' || !params.applicant_id) {
      return 'The request did not say which applicant to mark.';
    }
    if (params.applicant_id !== subjectRef) return 'The request named a different applicant than this task, so it was not run.';
  }
  return null;
}

/**
 * Stores the actions a run asked for. Shadow requests are dropped (logged as tool.denied, red
 * line: nothing leaves the machine at Shadow). Requests that do not fit the task are stored and
 * failed at once, so the refusal is on the record. -> the pending_action rows left `waiting`.
 */
export async function recordRequestedActions(client, { company, task, typeKey, agentId, rung, runId, actions }) {
  if (!Array.isArray(actions) || actions.length === 0) return [];
  const base = { company_id: company.id, actor_type: 'agent', actor_id: agentId, subject_type: 'task', subject_id: task.id };
  const toolOf = (a) => actionDef(a)?.tool || `action:${shortStr(a, 60)}`;

  if (!ACTING_RUNGS.has(rung)) {
    for (const a of actions.slice(0, MAX_ACTIONS_PER_RUN)) {
      const name = isObj(a) ? a.action : null;
      await logEvent({
        ...base, kind: 'tool.denied',
        details: {
          run_id: runId, tool: toolOf(name), input_summary: summaryOf(name, cleanParams(name, a?.params)).slice(0, 200),
          reason: 'At Shadow an agent reads and drafts only. The action request was dropped.', red_line: true,
        },
      }, client);
    }
    return [];
  }

  const waiting = [];
  const seen = new Set();
  for (const a of actions.slice(0, MAX_ACTIONS_PER_RUN)) {
    const action = isObj(a) && typeof a.action === 'string' ? a.action.slice(0, 60) : '';
    const params = cleanParams(action, isObj(a) ? a.params : null);
    const key = action + '\u0000' + JSON.stringify(params);
    if (seen.has(key)) continue; // the same ask twice in one run is one ask
    seen.add(key);

    const { rows: [pa] } = await client.query(
      `insert into pending_action (company_id, task_id, agent_id, action, params, state, created_at)
       values ($1, $2, $3, $4, $5, 'waiting', $6) returning *`,
      [company.id, task.id, agentId, action || 'unknown', JSON.stringify(params), now()]);
    await logEvent({
      ...base, kind: 'action.requested',
      details: { pending_action_id: pa.id, action: pa.action, summary: summaryOf(action, params) },
    }, client);
    const refused = checkRequest(action, params, { typeKey, subjectRef: task.subject_ref })
      || (!(await allowedHere(action, company, client)) ? NOT_THIS_COMPANY : null);
    if (refused) await failAction(client, company, pa, refused);
    else waiting.push(pa);
  }
  if (actions.length > MAX_ACTIONS_PER_RUN) {
    await logEvent({
      ...base, kind: 'tool.denied',
      details: {
        run_id: runId, tool: 'actions', input_summary: `${actions.length - MAX_ACTIONS_PER_RUN} more requests`,
        reason: `At most ${MAX_ACTIONS_PER_RUN} actions are taken from one run. The rest were dropped.`, red_line: false,
      },
    }, client);
  }
  return waiting;
}

async function failAction(client, company, pa, message) {
  await client.query(
    `update pending_action set state = 'failed', error = $2, done_at = $3 where id = $1`, [pa.id, message, now()]);
  await logEvent({
    company_id: company.id, actor_type: 'system', kind: 'action.failed', subject_type: 'task', subject_id: pa.task_id,
    details: { pending_action_id: pa.id, action: pa.action, error: message },
  }, client);
  await clearAccessBlock(client, pa.task_id);
  return 'failed';
}

/** The task's access block lifts once none of its actions is still blocked. */
async function clearAccessBlock(client, taskId) {
  if (!taskId) return;
  await client.query(
    `update task set block_reason = null
      where id = $1 and block_reason = 'access'
        and not exists (select 1 from pending_action where task_id = $1 and state = 'blocked')`, [taskId]);
}

/**
 * No live grant: park the action as blocked and mark its task. task.blocked_on_access is logged
 * once per (agent, action) while any of them stays blocked: it is what the guide turns into one
 * Keyring offer, and ten blocked marks should not read as ten requests.
 */
async function blockAction(client, company, pa, ctx) {
  await client.query('select pg_advisory_xact_lock(hashtext($1))', [`access:${pa.agent_id}:${pa.action}`]);
  const { rows: others } = await client.query(
    `select 1 from pending_action
      where company_id = $1 and agent_id = $2 and action = $3 and state = 'blocked' and id <> $4 limit 1`,
    [company.id, pa.agent_id, pa.action, pa.id]);
  await client.query(`update pending_action set state = 'blocked', grant_id = null where id = $1`, [pa.id]);
  await client.query(`update task set block_reason = 'access' where id = $1`, [pa.task_id]);
  if (others.length === 0) {
    const def = actionDef(pa.action);
    await logEvent({
      company_id: company.id, actor_type: 'system', kind: 'task.blocked_on_access', subject_type: 'task', subject_id: pa.task_id,
      details: {
        agent_id: pa.agent_id, agent_name: ctx.agentName || '', type: ctx.typeKey,
        action: pa.action, action_label: def.label, scope_label: def.scope_label,
        days: Number(config.keyring?.default_days) || 7,
        task_type_id: ctx.taskTypeId,
      },
    }, client);
  }
  return 'blocked';
}

/** The newest live grant that covers this agent, action and task type, or null. */
export async function findLiveGrant(client, { companyId, agentId, action, taskTypeId, at = now() }) {
  const { rows } = await client.query(
    `select * from access_grant
      where company_id = $1 and agent_id = $2 and action = $3 and task_type_id = $4
        and revoked_at is null and expires_at > $5
      order by expires_at desc, created_at desc limit 1`,
    [companyId, agentId, action, taskTypeId, at]);
  return rows[0] || null;
}

function plainDbError(err) {
  const code = String(err?.code || '');
  if (code === '28P01' || code === '28000') return 'The applications database refused the grant\'s login.';
  if (code === '42501') return 'The grant\'s login is not allowed to make that change.';
  if (code === '3D000' || code === '42P01') return 'The applications database or its applicant table was not found.';
  if (code === '57014') return 'The applications database took too long to answer.';
  if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'ECONNRESET'].includes(code)) {
    return 'Could not reach the applications database.';
  }
  if (/timeout/i.test(String(err?.message || ''))) return 'The applications database took too long to answer.';
  return 'The action could not be completed.';
}

/**
 * The one write a Keyring grant allows: exactly this statement, through a short-lived connection
 * made with the grant's own login. -> { changed } (false when the applicant was already reviewed).
 */
async function runMarkReviewed(connectionString, applicantId) {
  if (!/^postgres(ql)?:\/\//i.test(connectionString)) throw new ActionError('The grant does not hold a database login.');
  const db = new pg.Client({
    connectionString,
    connectionTimeoutMillis: DB_TIMEOUT_MS,
    statement_timeout: DB_TIMEOUT_MS,
    query_timeout: DB_TIMEOUT_MS + 2000,
    application_name: 'nightshift-keyring',
  });
  // A dropped socket must not become an uncaught exception (pg emits 'error' on the client).
  db.on('error', () => {});
  try {
    await db.connect();
    const r = await db.query(`update applicant set status = 'reviewed' where id = $1 and status = 'new'`, [applicantId]);
    return { changed: r.rowCount === 1 };
  } catch (err) {
    // Never pass err.message on: pg puts host and user names in some of them.
    throw new ActionError(plainDbError(err));
  } finally {
    await db.end().catch(() => {});
  }
}

const EXECUTORS = Object.freeze({
  mark_reviewed: (url, pa) => runMarkReviewed(url, pa.params.applicant_id),
});

/**
 * Performs one pending action now, if everything allows it. Runs inside the caller's transaction.
 * -> 'done' | 'blocked' | 'failed' | 'skipped' (already finished or declined)
 */
export async function performAction(client, { company, pendingActionId }) {
  const { rows: [pa] } = await client.query(
    `select * from pending_action where id = $1 and company_id = $2 for update`, [pendingActionId, company.id]);
  if (!pa || !['waiting', 'approved', 'blocked'].includes(pa.state)) return 'skipped';

  const { rows: [task] } = await client.query(
    `select t.*, tt.key as type_key, a.name as agent_name, tr.rung as current_rung
       from task t
       join task_type tt on tt.id = t.task_type_id
       join agent a on a.id = $3
       left join trust tr on tr.agent_id = $3 and tr.task_type_id = t.task_type_id
      where t.id = $1 and t.company_id = $2`,
    [pa.task_id, company.id, pa.agent_id]);
  if (!task) return failAction(client, company, pa, 'The task for this action is gone.');
  if (task.owner_agent_id !== pa.agent_id) return failAction(client, company, pa, 'Only the agent that did the task can act on it.');

  // Who allowed it: the owner (decided_at is set when a person approved), or a Solo/Silent rung
  // that ran unsampled and still holds now. A demotion in between means it was not allowed.
  const ownerApproved = pa.decided_at !== null;
  const shipping = SHIPPING_RUNGS.has(task.rung) && task.sampled !== true && SHIPPING_RUNGS.has(task.current_rung);
  if (!ownerApproved && !shipping) {
    return failAction(client, company, pa, 'The agent is no longer trusted to act without review, so this action was not run.');
  }

  const refused = checkRequest(pa.action, pa.params, { typeKey: task.type_key, subjectRef: task.subject_ref })
    || (!(await allowedHere(pa.action, company, client)) ? NOT_THIS_COMPANY : null);
  if (refused) return failAction(client, company, pa, refused);

  const grant = await findLiveGrant(client, {
    companyId: company.id, agentId: pa.agent_id, action: pa.action, taskTypeId: task.task_type_id,
  });
  if (!grant) {
    return blockAction(client, company, pa, { agentName: task.agent_name, typeKey: task.type_key, taskTypeId: task.task_type_id });
  }

  let result;
  try {
    const url = decryptSecret(grant.credential);
    result = await EXECUTORS[pa.action](url, pa); // pa.action passed checkRequest, so it is known
  } catch (err) {
    const message = err instanceof ActionError || err instanceof KeyringError ? err.message : 'The action could not be completed.';
    await client.query(`update pending_action set grant_id = $2 where id = $1`, [pa.id, grant.id]);
    return failAction(client, company, pa, message);
  }

  await client.query(
    `update pending_action set state = 'done', grant_id = $2, result = $3, error = null, done_at = $4 where id = $1`,
    [pa.id, grant.id, JSON.stringify(result), now()]);
  await logEvent({
    company_id: company.id, actor_type: 'system', kind: 'action.executed', subject_type: 'task', subject_id: pa.task_id,
    details: { pending_action_id: pa.id, action: pa.action, grant_id: grant.id },
  }, client);
  await clearAccessBlock(client, pa.task_id);
  return 'done';
}

/** The owner approved a draft: its waiting actions are approved and run (or block without a grant). */
export async function approveWaiting(client, { company, needsYouId, memberId }) {
  const { rows } = await client.query(
    `select * from pending_action where company_id = $1 and needs_you_id = $2 and state = 'waiting'
      order by created_at, id for update`, [company.id, needsYouId]);
  const out = [];
  for (const pa of rows) {
    await client.query(`update pending_action set state = 'approved', decided_at = $2 where id = $1`, [pa.id, now()]);
    await logEvent({
      company_id: company.id, actor_type: 'member', actor_id: memberId, kind: 'action.approved',
      subject_type: 'task', subject_id: pa.task_id, details: { pending_action_id: pa.id, action: pa.action },
    }, client);
    out.push(await performAction(client, { company, pendingActionId: pa.id }));
  }
  return out;
}

/** The owner edited or sent back the draft: its waiting actions are declined, never run. */
export async function declineWaiting(client, { company, needsYouId, memberId }) {
  const { rows } = await client.query(
    `update pending_action set state = 'declined', decided_at = $3
      where company_id = $1 and needs_you_id = $2 and state = 'waiting' returning *`,
    [company.id, needsYouId, now()]);
  for (const pa of rows) {
    await logEvent({
      company_id: company.id, actor_type: 'member', actor_id: memberId, kind: 'action.declined',
      subject_type: 'task', subject_id: pa.task_id, details: { pending_action_id: pa.id, action: pa.action },
    }, client);
  }
  return rows.length;
}

/** A new grant arrived: run that agent's blocked actions of that kind. -> { done, blocked, failed } */
export async function runBlockedActions(client, { company, agentId, action }) {
  const { rows } = await client.query(
    `select id from pending_action where company_id = $1 and agent_id = $2 and action = $3 and state = 'blocked'
      order by created_at, id`, [company.id, agentId, action]);
  const counts = { done: 0, blocked: 0, failed: 0 };
  for (const { id } of rows) {
    const r = await performAction(client, { company, pendingActionId: id });
    if (r in counts) counts[r]++;
  }
  return counts;
}

/** Actions attached to one Needs You item, for the inbox. */
export async function actionsForItem(companyId, needsYouId, run) {
  const { rows } = await run(
    `select id, action, params, state, error, created_at, done_at from pending_action
      where company_id = $1 and needs_you_id = $2 order by created_at, id`, [companyId, needsYouId]);
  return rows.map((r) => ({
    id: r.id, action: r.action, label: actionLabel(r.action), summary: summaryOf(r.action, r.params || {}),
    state: r.state, error: r.error, created_at: r.created_at, done_at: r.done_at,
  }));
}

export { summaryOf as actionSummary };
