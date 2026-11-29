// Needs You: anything waiting on a person. Resolving an item is the only way work leaves it.
// Approving a draft page is approving the draft, never the applicant: nothing here contacts,
// accepts or rejects anyone. The only outward thing approval can do is run the actions the draft
// carries (Phase 1: mark an applicant reviewed), and only through a Keyring grant.
import { query, tx } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { badRequest, conflict, notFound } from '../routes/http.js';
import { validateApplicantPage, validateGeneralDraft } from './shapes.js';
import { raiseCap } from './spend.js';
import { kickQueue } from './queue.js';
import { reopenFailedBrief } from './brief.js';
import { getCompanyById } from './company.js';
import { approveWaiting, declineWaiting, actionsForItem } from './actions.js';
import { addLesson, bumpStreak, demote, editSummary } from './trust.js';
import { resetRecheckThrottle } from './runs.js';
import { addRule, RULE_MAX } from './rules.js';

export const ACTIONS = {
  draft_review: ['approve', 'approve_edited', 'send_back'],
  spend_cap: ['raise_cap', 'wait'],
  agent_error: ['retry', 'dismiss'],
};

const ITEM_SELECT = `
  select n.id, n.kind, n.title, n.state, n.resolution, n.created_at, n.resolved_at, n.task_id,
         t.subject_label, n.body
    from needs_you n left join task t on t.id = n.task_id`;

export async function listInbox(companyId) {
  const [open, resolved] = await Promise.all([
    query(`${ITEM_SELECT} where n.company_id = $1 and n.state = 'open' order by n.created_at, n.id`, [companyId]),
    query(`${ITEM_SELECT} where n.company_id = $1 and n.state = 'resolved' order by n.resolved_at desc, n.id limit 20`, [companyId]),
  ]);
  return [...open.rows, ...resolved.rows];
}

export function taskShape(t) {
  if (!t) return null;
  const { id, state, subject_ref, subject_label, result, result_state, review_note, error, simulated, created_at, finished_at, reviewed_at } = t;
  return {
    id, state, subject_ref, subject_label, result, result_state, review_note, error, simulated, created_at, finished_at, reviewed_at,
    // Phase 1: the rung it ran at, whether Solo sampled it, and why it is blocked (if it is).
    rung: t.rung ?? null, sampled: t.sampled ?? null, block_reason: t.block_reason ?? null,
  };
}

export async function getInboxItem(companyId, itemId) {
  const { rows } = await query(`${ITEM_SELECT} where n.id = $1 and n.company_id = $2`, [itemId, companyId]);
  if (!rows[0]) throw notFound('No such item.');
  let task = null;
  if (rows[0].task_id) {
    ({ rows: [task] } = await query('select * from task where id = $1 and company_id = $2', [rows[0].task_id, companyId]));
  }
  // The outward actions riding on this item, with where each one stands now.
  const actions = await actionsForItem(companyId, rows[0].id, query);
  return { item: rows[0], task: taskShape(task), actions };
}

/** The edited result must still be a valid result for the task's type. */
function validateEdit(typeKey, task, edited) {
  if (typeKey === 'applicant_review') {
    const v = validateApplicantPage(edited, { expectedApplicantId: task.subject_ref });
    if (!v.ok) throw badRequest(`The edited page is not valid: ${v.message}`);
    if (v.forbidden_fields.length) {
      throw badRequest('A page cannot carry a recommendation, verdict, score or ranking. A person decides.');
    }
    return v.value;
  }
  const v = validateGeneralDraft(edited);
  if (!v.ok) throw badRequest(`The edited draft is not valid: ${v.message}`);
  return v.value;
}

/**
 * Review of one draft (Shadow, Co-pilot, or a Solo sample). Approve: streak + 1 and the draft's
 * waiting actions are approved and run. Edit or send back: a miss, so the agent drops a rung, the
 * correction becomes a lesson, and the waiting actions are declined. Returns nothing to run after.
 */
async function resolveDraft(client, { companyId, memberId, item, action, edited_result, note, always = false }) {
  const { rows: [task] } = await client.query(
    'select * from task where id = $1 and company_id = $2 for update', [item.task_id, companyId]);
  if (!task) throw notFound('The task for this item is gone.');
  if (task.state !== 'needs_you') throw conflict('wrong_state', 'This draft was already reviewed.');
  const { rows: [type] } = await client.query('select key, label from task_type where id = $1', [task.task_type_id]);
  const company = await getCompanyById(companyId, client);

  let result = task.result;
  let resultState;
  let reviewNote = null;
  if (action === 'approve') {
    resultState = 'approved_untouched';
  } else if (action === 'approve_edited') {
    result = validateEdit(type.key, task, edited_result);
    resultState = 'approved_edited';
  } else {
    if (typeof note !== 'string' || !note.trim()) throw badRequest('Say what to change when sending a draft back.');
    if (note.trim().length > 2000) throw badRequest('note can be at most 2000 characters.');
    reviewNote = note.trim();
    resultState = 'sent_back';
  }

  await client.query(
    `update task set state = 'done', result = $2, result_state = $3, review_note = $4, reviewed_at = now()
      where id = $1`,
    [task.id, JSON.stringify(result), resultState, reviewNote]);
  const details = { agent_id: task.owner_agent_id, type: type.key };
  if (reviewNote) details.note = reviewNote;
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: `result.${resultState}`, subject_type: 'task', subject_id: task.id, details,
  }, client);

  const ids = { companyId, agentId: task.owner_agent_id, taskTypeId: task.task_type_id };
  if (action === 'approve') {
    await bumpStreak(client, ids);
    await approveWaiting(client, { company, needsYouId: item.id, memberId });
  } else {
    await declineWaiting(client, { company, needsYouId: item.id, memberId });
    await demote(client, { ...ids, reason: resultState });
    await addLesson(client, task.owner_agent_id,
      action === 'send_back' ? reviewNote : editSummary(task.result, result, type.label));
    // "Always do this": the note also becomes a standing rule for this agent and this kind of
    // work, in the same transaction, so a rule that cannot be kept (too long, too many) stops the
    // whole send-back and the owner can shorten it or switch it off.
    if (action === 'send_back' && always) {
      await addRule(client, {
        companyId, agentId: task.owner_agent_id, taskTypeId: task.task_type_id, text: reviewNote,
        source: 'send_back', sourceTaskId: task.id, memberId,
        tooLong: `A standing rule can be at most ${RULE_MAX} characters. Shorten the note, or turn off Always do this.`,
      });
    }
  }
  return null;
}

async function resolveSpendCap(client, { companyId, memberId, item, action }) {
  if (action === 'wait') return null;
  const total = item.body?.scope === 'total';
  // An item the total cap opened raises the total of all companies (M.4), once.
  await raiseCap(client, { companyId, memberId, scope: total ? 'total' : null });
  if (!total) return () => kickQueue(companyId);
  // The same wall stopped the other companies: their open total items close too, and their
  // paused work goes back in line, as if each had been raised. The total is raised only here.
  const others = await resolveOtherTotalItems(client, { companyId, itemId: item.id });
  return () => {
    kickQueue(companyId);
    for (const cid of others) kickQueue(cid);
  };
}

/**
 * Closes every other open scope 'total' spend-cap item, in companies other than this one (an
 * archived one's queue stays still until it is restored).
 * Each is resolved by that company's owner (the same account), logged in that company with
 * { by: 'total_raise', from_company }, and its blocked tasks are queued again. -> company ids.
 */
async function resolveOtherTotalItems(client, { companyId, itemId }) {
  const { rows: items } = await client.query(
    `select n.id, n.company_id,
            (select m.id from member m where m.company_id = n.company_id and m.role = 'owner' order by m.created_at limit 1) as owner_id
       from needs_you n
      where n.kind = 'spend_cap' and n.state = 'open' and n.body->>'scope' = 'total'
        and n.company_id <> $1 and n.id <> $2
      order by n.created_at, n.id
      for update of n`, [companyId, itemId]);
  const companies = [];
  for (const it of items) {
    await client.query(
      `update needs_you set state = 'resolved', resolution = 'raise_cap', resolved_at = now(), resolved_by = $2 where id = $1`,
      [it.id, it.owner_id]);
    await logEvent({
      company_id: it.company_id, actor_type: it.owner_id ? 'member' : 'system', actor_id: it.owner_id,
      kind: 'needs_you.resolved', subject_type: 'needs_you', subject_id: it.id,
      details: { kind: 'spend_cap', action: 'raise_cap', by: 'total_raise', from_company: companyId },
    }, client);
    await client.query(
      `update task set state = 'queued', block_reason = null where company_id = $1 and state = 'blocked'`, [it.company_id]);
    if (!companies.includes(it.company_id)) companies.push(it.company_id);
  }
  return companies;
}

async function resolveAgentError(client, { companyId, item, action }) {
  if (action === 'dismiss') return null;
  // Try again after signing in: the next run re-checks the connection right away.
  resetRecheckThrottle(companyId);
  if (item.body?.brief_id) return reopenFailedBrief(client, companyId, item.body.brief_id);
  if (item.task_id) {
    // A sign-in failure left its task queued; an ordinary failure left it failed. Both go back in line.
    await client.query(
      `update task set state = 'queued', error = null, started_at = null, finished_at = null
        where id = $1 and company_id = $2 and state in ('failed', 'queued')`,
      [item.task_id, companyId]);
  }
  return () => kickQueue(companyId);
}

/**
 * Resolves one item. Work that should only start after commit (queue, brief redraft) is
 * returned from the per-kind handler and run once the transaction is done.
 */
export async function resolveItem({ companyId, memberId, itemId, action, edited_result, note, always = false }) {
  const after = await tx(async (client) => {
    const { rows: [item] } = await client.query(
      'select * from needs_you where id = $1 and company_id = $2 for update', [itemId, companyId]);
    if (!item) throw notFound('No such item.');
    if (item.state !== 'open') throw conflict('already_resolved', 'This item is already resolved.');
    const allowed = ACTIONS[item.kind] || [];
    if (!allowed.includes(action)) {
      throw badRequest(`action must be one of: ${allowed.join(', ') || 'none for this item'}.`);
    }

    if (always === true && !(item.kind === 'draft_review' && action === 'send_back')) {
      throw badRequest('Always do this goes with Send back.');
    }
    const args = { companyId, memberId, item, action, edited_result, note, always: always === true };
    let then = null;
    if (item.kind === 'draft_review') then = await resolveDraft(client, args);
    else if (item.kind === 'spend_cap') then = await resolveSpendCap(client, args);
    else if (item.kind === 'agent_error') then = await resolveAgentError(client, args);

    const resolution = item.kind === 'draft_review'
      ? { approve: 'approved_untouched', approve_edited: 'approved_edited', send_back: 'sent_back' }[action]
      : action;
    await client.query(
      `update needs_you set state = 'resolved', resolution = $2, resolved_at = now(), resolved_by = $3 where id = $1`,
      [item.id, resolution, memberId]);
    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'needs_you.resolved', subject_type: 'needs_you', subject_id: item.id,
      details: { kind: item.kind, action },
    }, client);
    return then;
  });
  if (after) after();
}
