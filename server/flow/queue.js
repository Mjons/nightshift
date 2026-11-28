// The task queue: one applicant run at a time per company, oldest task first.
// A failed run fails only its task and the queue moves on. Two things stop the queue instead:
// a spend cap (the next task would be refused too) and a wall every task would hit the same way:
// no sign-in, an API key where the plan login should be, or the plan's usage limit. Those tasks
// stay queued until the owner deals with it and presses Retry. Nothing falls back to a key.
import { query, tx } from '../db/pool.js';
import { config } from '../config.js';
import { env, resolveFromRoot } from '../env.js';
import { logEvent } from '../events/log.js';
import { getCompanyById, getAgents, openNeedsYou, postMessage } from './company.js';
import { runAgent, plainError, STOP_AND_ASK } from './runs.js';
import { validateApplicantPage } from './shapes.js';
import { track } from './background.js';

const active = new Map(); // companyId -> { promise, again }

/** Starts draining the queue, or asks the running drain to look again when it finishes. */
export function kickQueue(companyId) {
  const current = active.get(companyId);
  if (current) {
    current.again = true;
    return current.promise;
  }
  const entry = { again: false, promise: null };
  entry.promise = track((async () => {
    try {
      do {
        entry.again = false;
        await drain(companyId);
      } while (entry.again);
    } finally {
      active.delete(companyId);
    }
  })(), 'queue');
  active.set(companyId, entry);
  return entry.promise;
}

export function queueIdle(companyId) {
  return active.get(companyId)?.promise ?? Promise.resolve();
}

async function drain(companyId) {
  for (;;) {
    const { rows } = await query(
      `select t.* from task t join brief b on b.id = t.brief_id
        where t.company_id = $1 and t.state = 'queued' and b.state in ('confirmed', 'completed')
        order by t.created_at, t.id limit 1`,
      [companyId]);
    if (!rows[0]) return;
    const company = await getCompanyById(companyId);
    const outcome = await runTask(company, rows[0]);
    if (outcome === 'stop') return;
  }
}

async function runTask(company, queued) {
  const { worker } = await getAgents(company.id);
  const task = await tx(async (client) => {
    const { rows } = await client.query(
      `update task set state = 'running', started_at = now()
        where id = $1 and state = 'queued' returning *`, [queued.id]);
    if (!rows[0]) return null;
    await logEvent({
      company_id: company.id, actor_type: 'agent', actor_id: rows[0].owner_agent_id,
      kind: 'task.started', subject_type: 'task', subject_id: rows[0].id, details: {},
    }, client);
    return rows[0];
  });
  if (!task) return 'continue'; // someone else claimed it

  const [{ rows: briefRows }, { rows: trustRows }] = await Promise.all([
    query('select * from brief where id = $1', [task.brief_id]),
    query('select rung from trust where agent_id = $1 and task_type_id = $2', [task.owner_agent_id, task.task_type_id]),
  ]);
  const brief = briefRows[0];
  const agent = worker && worker.id === task.owner_agent_id
    ? worker
    : (await query('select * from agent where id = $1', [task.owner_agent_id])).rows[0];
  const ar = config.applicant_review || {};

  const r = await runAgent({
    company, agent,
    purpose: 'applicant_review',
    rung: trustRows[0]?.rung || 'shadow',
    input: {
      applicant_id: task.subject_ref,
      applicant_label: task.subject_label,
      brief: {
        goal: brief.goal, done_looks_like: brief.done_looks_like, limits: brief.limits,
        check_in: brief.check_in, access_needed: brief.access_needed,
      },
      sample_dir: resolveFromRoot(env('SAMPLE_PROJECT_DIR')),
      web_search: ar.web_search === true,
      max_web_searches: Number(ar.max_web_searches) || 0,
    },
    subject: { type: 'task', id: task.id },
    taskId: task.id,
    maxTurns: ar.max_turns,
    validate: (s) => validateApplicantPage(s, { expectedApplicantId: task.subject_ref }),
  });

  if (r.status === 'blocked') return 'stop'; // recordCapHit already parked the task as blocked

  if (r.status === 'failed' && STOP_AND_ASK.includes(r.error.code)) {
    const code = r.error.code;
    const title = {
      auth: 'Sign in to Claude Code',
      api_key_refused: 'An API key was found. Nightshift did not use it',
      plan_limit: 'Your Claude plan hit its limit',
      rate_limit: 'Claude reported a usage limit',
    }[code];
    await tx(async (client) => {
      await client.query(
        `update task set state = 'queued', started_at = null where id = $1 and state = 'running'`, [task.id]);
      // One item per kind of wall is enough; a restart that hits it again must not pile up more.
      const { rows } = await client.query(
        `select 1 from needs_you where company_id = $1 and kind = 'agent_error' and state = 'open'
            and body->>'code' = $2 limit 1`, [company.id, code]);
      if (rows[0]) return;
      await openNeedsYou(client, {
        companyId: company.id, kind: 'agent_error', taskId: task.id, agentId: agent.id,
        title,
        body: { code, message: plainError(r.error), error: r.error, task_id: task.id },
        extraDetails: { task_id: task.id, requeued: true },
      });
    });
    return 'stop';
  }

  if (r.status === 'failed') {
    await tx(async (client) => {
      await client.query(
        `update task set state = 'failed', error = $2, simulated = $3, finished_at = now() where id = $1`,
        [task.id, r.error.message || r.error.code, r.result?.simulated === true]);
      await logEvent({
        company_id: company.id, actor_type: 'agent', actor_id: agent.id,
        kind: 'task.failed', subject_type: 'task', subject_id: task.id, details: { error: r.error },
      }, client);
      await openNeedsYou(client, {
        companyId: company.id, kind: 'agent_error', taskId: task.id, agentId: agent.id,
        title: `Could not draft a page for ${task.subject_label || task.subject_ref}`,
        body: { code: r.error.code, message: plainError(r.error), error: r.error, task_id: task.id },
      });
      await maybeCompleteBrief(company.id, task.brief_id, client);
    });
    return 'continue';
  }

  await tx(async (client) => {
    await client.query(
      `update task set state = 'needs_you', result = $2, result_state = 'draft', error = null,
              simulated = $3, finished_at = now()
        where id = $1`,
      [task.id, JSON.stringify(r.value), r.result.simulated === true]);
    await logEvent({
      company_id: company.id, actor_type: 'agent', actor_id: agent.id,
      kind: 'task.finished', subject_type: 'task', subject_id: task.id, details: {},
    }, client);
    const item = await openNeedsYou(client, {
      companyId: company.id, kind: 'draft_review', taskId: task.id, agentId: agent.id,
      title: `Draft page: ${task.subject_label || task.subject_ref}`,
      body: { applicant_id: task.subject_ref, brief_id: task.brief_id, simulated: r.result.simulated === true },
    });
    await logEvent({
      company_id: company.id, actor_type: 'agent', actor_id: agent.id,
      kind: 'draft.delivered', subject_type: 'task', subject_id: task.id, details: { needs_you_id: item.id },
    }, client);
    await maybeCompleteBrief(company.id, task.brief_id, client);
  });
  return 'continue';
}

/**
 * The brief is done once none of its tasks is still waiting to run or running.
 * Pass the transaction that changed the last task, so nobody can see "all drafts in" with the
 * brief still confirmed.
 */
export async function maybeCompleteBrief(companyId, briefId, outer) {
  const inTx = outer ? (fn) => fn(outer) : tx;
  await inTx(async (client) => {
    const { rows: [brief] } = await client.query(
      'select * from brief where id = $1 and company_id = $2 for update', [briefId, companyId]);
    if (!brief || brief.state !== 'confirmed') return;
    const { rows: [c] } = await client.query(
      `select count(*)::int as total,
              count(*) filter (where state in ('queued', 'running', 'blocked'))::int as open,
              count(*) filter (where result is not null)::int as drafts
         from task where brief_id = $1`, [briefId]);
    if (c.open > 0) return;
    await client.query(`update brief set state = 'completed', completed_at = now(), updated_at = now() where id = $1`, [briefId]);
    await logEvent({
      company_id: companyId, actor_type: 'system', kind: 'brief.completed',
      subject_type: 'brief', subject_id: briefId, details: { tasks: c.total },
    }, client);
    if (c.total > 0) {
      const { chief } = await getAgents(companyId, client);
      await postMessage(client, {
        companyId, authorType: 'agent', authorId: chief.id,
        body: `All ${c.drafts} drafts are in Needs You. Nothing was sent to anyone.`,
      });
    }
  });
}
