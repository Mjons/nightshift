// The task queue: one run at a time per company, oldest task first. Each task runs at its agent's
// rung for that task type: Shadow and Co-pilot results wait in Needs You, Solo ships all but a
// sample, Silent ships everything. Actions an agent asks for are stored and run by the server.
// A failed run fails only its task and the queue moves on. Two things stop the queue instead:
// a spend cap (the next task would be refused too) and a wall every task would hit the same way:
// no sign-in, an API key where the plan login should be, or the plan's usage limit. Those tasks
// stay queued until the owner deals with it and presses Retry. Nothing falls back to a key.
import { query, tx } from '../db/pool.js';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { getCompanyById, getAgents, openNeedsYou, postMessage, companyFolder, isHighSignal, isArchived } from './company.js';
import { runAgent, plainError, STOP_AND_ASK } from './runs.js';
import { validateApplicantPage, validateGeneralDraft } from './shapes.js';
import { track } from './background.js';
import { RUNGS, actionLabel, performAction, recordRequestedActions } from './actions.js';
import { takeSoloSample } from './trust.js';
import { rulesForRun } from './rules.js';
import { generalDraftFacts } from '../agents/prompts.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
    // M.3: an archived company starts no new work. A run already going finishes; the rest waits.
    if (await isArchived(companyId)) return;
    // A task whose agent is retired is never picked: it stays queued, on the record, unrun.
    const { rows } = await query(
      `select t.* from task t join brief b on b.id = t.brief_id join agent a on a.id = t.owner_agent_id
        where t.company_id = $1 and t.state = 'queued' and b.state in ('confirmed', 'completed')
          and not a.retired
        order by t.created_at, t.id limit 1`,
      [companyId]);
    if (!rows[0]) return;
    const company = await getCompanyById(companyId);
    const outcome = await runTask(company, rows[0]);
    if (outcome === 'stop') return;
  }
}

const RUN_RUNGS = new Set(RUNGS);

/** What a task's type needs: purpose, validator, input and labels. */
async function taskPlan(company, task, brief, agent, typeRow) {
  const briefFields = {
    goal: brief.goal, done_looks_like: brief.done_looks_like, limits: brief.limits,
    check_in: brief.check_in, access_needed: brief.access_needed,
  };
  const lessons = Array.isArray(agent.lessons) ? agent.lessons.filter((x) => typeof x === 'string').slice(-10) : [];
  // The owner's standing rules for this agent: all its work, then this kind of work (Phase 1.6).
  const rules = await rulesForRun(company.id, agent.id, typeRow.id);
  const sampleDir = companyFolder(company);
  // Web search only when the owner turned it on for the company and the work type allows it.
  const companySearch = company.web_search === true;
  const label = task.subject_label || task.subject_ref;

  if (typeRow.key === 'applicant_review') {
    const ar = config.applicant_review || {};
    return {
      purpose: 'applicant_review',
      maxTurns: ar.max_turns,
      validate: (s) => validateApplicantPage(s, { expectedApplicantId: task.subject_ref }),
      input: {
        applicant_id: task.subject_ref,
        applicant_label: task.subject_label,
        brief: briefFields,
        worker_name: agent.name || '',
        lessons,
        rules,
        sample_dir: sampleDir,
        web_search: companySearch && ar.web_search === true,
        max_web_searches: Number(ar.max_web_searches) || 0,
      },
      reviewTitle: `Draft page: ${label}`,
      failTitle: `Could not draft a page for ${label}`,
      reviewBody: { applicant_id: task.subject_ref },
    };
  }

  // Any other type is a general draft about the Load Map item the task points at.
  const gd = config.general_draft || {};
  let item = null;
  if (UUID.test(String(task.subject_ref || ''))) {
    ({ rows: [item] } = await query(
      'select id, title, detail from load_item where id = $1 and company_id = $2', [task.subject_ref, task.company_id]));
  }
  const title = item?.title || task.subject_label || 'Untitled';
  return {
    purpose: 'general_draft',
    maxTurns: gd.max_turns,
    validate: validateGeneralDraft,
    input: {
      item: { title, detail: item?.detail || '' },
      brief: briefFields,
      worker_name: agent.name || '',
      // Phase 1.9: the company's name, what it does, its red lines, and the owner's instructions
      // for this agent (null = the standard playbook), for generalDraftSystemPrompt.
      ...generalDraftFacts(company, agent),
      lessons,
      rules,
      sample_dir: sampleDir,
      web_search: companySearch && gd.web_search === true,
      max_web_searches: Number(gd.max_web_searches) || 0,
    },
    reviewTitle: `Draft: ${title}`,
    failTitle: `Could not finish the draft: ${title}`,
    reviewBody: { load_item_id: item?.id || null },
  };
}

async function runTask(company, queued) {
  const task = await tx(async (client) => {
    const { rows } = await client.query(
      `update task set state = 'running', started_at = now(),
              block_reason = case when block_reason = 'spend_cap' then null else block_reason end
        where id = $1 and state = 'queued' returning *`, [queued.id]);
    if (!rows[0]) return null;
    await logEvent({
      company_id: company.id, actor_type: 'agent', actor_id: rows[0].owner_agent_id,
      kind: 'task.started', subject_type: 'task', subject_id: rows[0].id, details: {},
    }, client);
    return rows[0];
  });
  if (!task) return 'continue'; // someone else claimed it

  const [{ rows: [brief] }, { rows: [trustRow] }, { rows: [agent] }, { rows: [typeRow] }] = await Promise.all([
    query('select * from brief where id = $1', [task.brief_id]),
    query('select rung from trust where agent_id = $1 and task_type_id = $2', [task.owner_agent_id, task.task_type_id]),
    query('select * from agent where id = $1', [task.owner_agent_id]),
    query('select * from task_type where id = $1', [task.task_type_id]),
  ]);
  // No trust record, or a rung this code does not know: run at the bottom rung.
  const rung = RUN_RUNGS.has(trustRow?.rung) ? trustRow.rung : 'shadow';
  // Claimed in the gap between the pick and now by an agent that was retired: put it back.
  if (agent?.retired) {
    await query(`update task set state = 'queued', started_at = null where id = $1 and state = 'running'`, [task.id]);
    return 'continue';
  }
  await query('update task set rung = $2 where id = $1', [task.id, rung]);
  // Applicant review reads the High Signal sample. Anywhere else it fails closed, unrun.
  const plan = typeRow.key === 'applicant_review' && !isHighSignal(company)
    ? null
    : await taskPlan(company, task, brief, agent, typeRow);
  const r = plan ? await runAgent({
    company, agent,
    purpose: plan.purpose,
    rung,
    input: plan.input,
    subject: { type: 'task', id: task.id },
    taskId: task.id,
    maxTurns: plan.maxTurns,
    validate: plan.validate,
  }) : {
    status: 'failed', run_id: null, result: null,
    error: { code: 'not_available', message: 'Applicant review is only part of the High Signal sample.' },
  };

  if (r.status === 'blocked') return 'stop'; // recordCapHit already parked the task as blocked

  // Archived between the pick and the run: the task goes back in line, unrun, for a restore.
  if (r.status === 'failed' && r.error.code === 'archived') {
    await query(`update task set state = 'queued', started_at = null where id = $1 and state = 'running'`, [task.id]);
    return 'stop';
  }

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
        title: plan?.failTitle || `Could not run: ${task.subject_label || task.subject_ref}`,
        body: { code: r.error.code, message: plainError(r.error), error: r.error, task_id: task.id },
      });
      await maybeCompleteBrief(company.id, task.brief_id, client);
    });
    return 'continue';
  }

  await tx(async (client) => {
    const simulated = r.result.simulated === true;
    const ids = { companyId: company.id, agentId: agent.id, taskTypeId: task.task_type_id };
    // Solo reviews one result in N; Silent never; Shadow and Co-pilot always.
    let review = true;
    let sampled = null;
    if (rung === 'solo') {
      sampled = await takeSoloSample(client, ids);
      review = sampled;
    } else if (rung === 'silent') {
      review = false;
    }

    await client.query(
      `update task set state = $2, result = $3, result_state = $4, error = null, simulated = $5, sampled = $6,
              finished_at = now(), reviewed_at = null
        where id = $1`,
      [task.id, review ? 'needs_you' : 'done', JSON.stringify(r.value), review ? 'draft' : 'shipped', simulated, sampled]);
    await logEvent({
      company_id: company.id, actor_type: 'agent', actor_id: agent.id,
      kind: 'task.finished', subject_type: 'task', subject_id: task.id, details: {},
    }, client);

    const finished = { ...task, rung, sampled };
    const waiting = await recordRequestedActions(client, {
      company, task: finished, typeKey: typeRow.key, agentId: agent.id, rung, runId: r.run_id,
      actions: Array.isArray(r.result.actions) ? r.result.actions : [],
    });

    if (review) {
      if (sampled) {
        await logEvent({
          company_id: company.id, actor_type: 'system', kind: 'result.sampled',
          subject_type: 'task', subject_id: task.id, details: { agent_id: agent.id, type: typeRow.key },
        }, client);
      }
      const body = { ...plan.reviewBody, brief_id: task.brief_id, type: typeRow.key, rung, simulated };
      if (sampled) body.sampled = true;
      if (waiting.length) {
        body.pending_action_ids = waiting.map((pa) => pa.id);
        body.actions = waiting.map((pa) => ({ id: pa.id, action: pa.action, label: actionLabel(pa.action) }));
      }
      const item = await openNeedsYou(client, {
        companyId: company.id, kind: 'draft_review', taskId: task.id, agentId: agent.id,
        title: plan.reviewTitle, body,
      });
      if (waiting.length) {
        await client.query('update pending_action set needs_you_id = $2 where id = any($1)', [waiting.map((pa) => pa.id), item.id]);
      }
      await logEvent({
        company_id: company.id, actor_type: 'agent', actor_id: agent.id,
        kind: 'draft.delivered', subject_type: 'task', subject_id: task.id, details: { needs_you_id: item.id },
      }, client);
    } else {
      await logEvent({
        company_id: company.id, actor_type: 'system', kind: 'result.shipped',
        subject_type: 'task', subject_id: task.id, details: { agent_id: agent.id, type: typeRow.key, rung },
      }, client);
      // Shipped: the rung itself is the approval, so actions run now (or block without a grant).
      for (const pa of waiting) await performAction(client, { company, pendingActionId: pa.id });
    }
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
              count(*) filter (where result is not null)::int as drafts,
              count(*) filter (where result_state = 'shipped')::int as shipped,
              (select count(*)::int from pending_action pa join task t2 on t2.id = pa.task_id
                where t2.brief_id = $1 and pa.state = 'done') as acted
         from task where brief_id = $1`, [briefId]);
    if (c.open > 0) return;
    await client.query(`update brief set state = 'completed', completed_at = now(), updated_at = now() where id = $1`, [briefId]);
    await logEvent({
      company_id: companyId, actor_type: 'system', kind: 'brief.completed',
      subject_type: 'brief', subject_id: briefId, details: { tasks: c.total },
    }, client);
    if (c.total > 0) {
      const { chief } = await getAgents(companyId, client);
      // The Phase 0 line promises nothing left the machine; say it only when that is true.
      const body = c.shipped === 0 && c.acted === 0
        ? (c.drafts === 1 ? 'The draft is in Needs You. Nothing was sent to anyone.' : `All ${c.drafts} drafts are in Needs You. Nothing was sent to anyone.`)
        : `All ${c.drafts} done: ${c.drafts - c.shipped} in Needs You, ${c.shipped} shipped.`;
      await postMessage(client, { companyId, authorType: 'agent', authorId: chief.id, body });
    }
  });
}
