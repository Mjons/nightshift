// The brief: the owner's answer becomes a Chief draft, the owner edits and confirms it,
// and confirming turns it into one task per new applicant.
import { query, tx, samplePool } from '../db/pool.js';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { HttpError, conflict, notFound } from '../routes/http.js';
import { getCompanyById, getAgents, getOwner, getTaskType, openNeedsYou, postMessage } from './company.js';
import { runAgent, plainError } from './runs.js';
import { validateBriefDraft, BRIEF_FIELDS } from './shapes.js';
import { kickQueue, maybeCompleteBrief } from './queue.js';
import { track } from './background.js';

export const LINES = {
  answered: "Let's hand that off. I'll draft the brief.",
  confirmed: (n) => `On it. ${n} applicants. Drafts land in Needs You as they finish.`,
  confirmedNone: 'No new applicants right now. Nothing to draft.',
  draftFailed: "I couldn't draft that brief. It's in Needs You with the reason.",
};

export const DAY_ONE_TASK = {
  key: 'applicant_review',
  label: 'Applicant review',
  description: 'For each new applicant, draft one page that checks the application against the three published entry rules. A person decides. Nothing is sent.',
};

// Chief has no tools, so a couple of turns is plenty to produce structured output.
const CHIEF_MAX_TURNS = 4;

/** A brief in one of these states is the one the stage follows. */
export const ACTIVE_STATES = ['drafting', 'draft', 'confirmed', 'completed'];

async function activeBriefExists(client, companyId) {
  const { rows } = await client.query(
    `select 1 from brief where company_id = $1 and state = any($2) limit 1`, [companyId, ACTIVE_STATES]);
  return rows.length > 0;
}

/** Locks Chief's row so two answers sent at once cannot both start a brief. */
async function lockChief(client, companyId) {
  const { rows } = await client.query(
    `select * from agent where company_id = $1 and kind = 'chief' for update`, [companyId]);
  return rows[0];
}

/** First owner.answered unlocks Briefs and Needs You. */
async function unlockModules(client, companyId) {
  const { rows } = await client.query(
    `select id, module, status from module_state
      where company_id = $1 and module in ('briefs', 'needs_you') and status <> 'unlocked'
      for update`, [companyId]);
  for (const r of rows) {
    await client.query(`update module_state set status = 'unlocked', updated_at = now() where id = $1`, [r.id]);
    await logEvent({
      company_id: companyId, actor_type: 'system', kind: 'module.state_changed',
      details: { module: r.module, from: r.status, to: 'unlocked' },
    }, client);
  }
}

/** The owner's answer to Chief's question. Starts the brief draft in the background. */
export async function answerQuestion({ companyId, memberId, text }) {
  const briefId = await tx(async (client) => {
    const chief = await lockChief(client, companyId);
    if (!chief?.name) throw conflict('wrong_stage', 'Name Chief first.');
    if (await activeBriefExists(client, companyId)) throw conflict('busy', 'There is already a brief.');
    const taskType = await getTaskType(companyId, DAY_ONE_TASK.key, client);

    await postMessage(client, { companyId, authorType: 'member', authorId: memberId, body: text });
    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'owner.answered', details: { text },
    }, client);
    await unlockModules(client, companyId);
    const { rows } = await client.query(
      `insert into brief (company_id, task_type_id, created_by_member_id, source_answer, state)
       values ($1, $2, $3, $4, 'drafting') returning id`,
      [companyId, taskType?.id ?? null, memberId, text]);
    await postMessage(client, { companyId, authorType: 'agent', authorId: chief.id, body: LINES.answered });
    return rows[0].id;
  });
  track(draftBrief(companyId, briefId), 'brief');
  return briefId;
}

/** Runs Chief on a brief in `drafting`. Never throws: any failure lands in Needs You. */
export async function draftBrief(companyId, briefId) {
  try {
    const company = await getCompanyById(companyId);
    const { chief } = await getAgents(companyId);
    const owner = await getOwner(companyId);
    const { rows: [brief] } = await query('select * from brief where id = $1 and company_id = $2', [briefId, companyId]);
    if (!brief || brief.state !== 'drafting') return;

    const r = await runAgent({
      company, agent: chief,
      purpose: 'chief_brief',
      rung: 'none',
      input: {
        owner_name: owner?.name || '',
        chief_name: chief.name,
        company_name: company.name,
        answer: brief.source_answer || '',
        red_lines: company.red_lines || [],
        day_one_task: DAY_ONE_TASK,
      },
      subject: { type: 'brief', id: briefId },
      maxTurns: CHIEF_MAX_TURNS,
      validate: validateBriefDraft,
    });

    if (r.status === 'blocked') {
      return failBrief(companyId, chief, briefId, { code: 'spend_cap', message: 'Daily spend cap reached.' });
    }
    if (r.status === 'failed') return failBrief(companyId, chief, briefId, r.error);

    const d = r.value;
    await tx(async (client) => {
      const { rowCount } = await client.query(
        `update brief set goal = $2, done_looks_like = $3, limits = $4, check_in = $5, access_needed = $6,
                chief_note = $7, drafted_by_agent_id = $8, state = 'draft', updated_at = now()
          where id = $1 and state = 'drafting'`,
        [briefId, d.goal, d.done_looks_like, d.limits, d.check_in, d.access_needed, d.say, chief.id]);
      if (!rowCount) return;
      await logEvent({
        company_id: companyId, actor_type: 'agent', actor_id: chief.id,
        kind: 'brief.drafted', subject_type: 'brief', subject_id: briefId,
        details: { matched_answer: d.matched_answer },
      }, client);
      await postMessage(client, {
        companyId, authorType: 'agent', authorId: chief.id, kind: 'brief_card', body: d.say, meta: { brief_id: briefId },
      });
    });
  } catch (err) {
    // A database hiccup must not leave the stage stuck on "drafting" forever.
    console.error('[brief] draft failed:', err.message);
    const { chief } = await getAgents(companyId).catch(() => ({}));
    if (chief) await failBrief(companyId, chief, briefId, { code: 'crashed', message: 'Drafting stopped unexpectedly.' }).catch(() => {});
  }
}

async function failBrief(companyId, chief, briefId, error) {
  await tx(async (client) => {
    const { rowCount } = await client.query(
      `update brief set state = 'failed', updated_at = now() where id = $1 and state = 'drafting'`, [briefId]);
    if (!rowCount) return;
    await postMessage(client, { companyId, authorType: 'agent', authorId: chief.id, body: LINES.draftFailed });
    await openNeedsYou(client, {
      companyId, kind: 'agent_error', agentId: chief.id,
      title: "Chief couldn't draft the brief",
      body: { code: error.code, message: plainError(error), error, brief_id: briefId },
      extraDetails: { brief_id: briefId },
    });
  });
}

export async function getBrief(companyId, briefId) {
  const { rows } = await query('select * from brief where id = $1 and company_id = $2', [briefId, companyId]);
  if (!rows[0]) throw notFound('No such brief.');
  return rows[0];
}

/** Owner edits to the draft card. Logs which fields actually changed. */
export async function editBrief({ companyId, memberId, briefId, fields }) {
  return tx(async (client) => {
    const { rows: [brief] } = await client.query(
      'select * from brief where id = $1 and company_id = $2 for update', [briefId, companyId]);
    if (!brief) throw notFound('No such brief.');
    if (brief.state !== 'draft') throw conflict('wrong_state', 'Only a draft brief can be edited.');
    const changed = BRIEF_FIELDS.filter((f) => f in fields && fields[f] !== brief[f]);
    if (!changed.length) return brief;
    const sets = changed.map((f, i) => `${f} = $${i + 2}`).join(', ');
    const { rows } = await client.query(
      `update brief set ${sets}, updated_at = now() where id = $1 returning *`,
      [briefId, ...changed.map((f) => fields[f])]);
    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'brief.edited', subject_type: 'brief', subject_id: briefId, details: { fields: changed },
    }, client);
    return rows[0];
  });
}

async function newApplicants() {
  const limit = Number(config.applicant_review?.max_applicants_per_brief) || 10;
  try {
    const { rows } = await samplePool().query(
      `select id, full_name from applicant where status = 'new' order by submitted_at limit $1`, [limit]);
    return rows;
  } catch (err) {
    console.error('[brief] applicant list unavailable:', err.message);
    throw new HttpError(503, 'sample_unavailable', 'Could not read the applications database. Is it running?');
  }
}

/** Confirm: one task per new applicant, handed to the worker, then the queue starts. */
export async function confirmBrief({ companyId, memberId, briefId }) {
  // Read before the transaction: the sample DB is another server and must not hold our locks open.
  const applicants = await newApplicants();
  const n = await tx(async (client) => {
    const { rows: [brief] } = await client.query(
      'select * from brief where id = $1 and company_id = $2 for update', [briefId, companyId]);
    if (!brief) throw notFound('No such brief.');
    if (brief.state !== 'draft') throw conflict('wrong_state', 'Only a draft brief can be confirmed.');
    const { chief, worker } = await getAgents(companyId, client);
    const taskType = await getTaskType(companyId, DAY_ONE_TASK.key, client);

    await client.query(
      `update brief set state = 'confirmed', confirmed_at = now(), updated_at = now() where id = $1`, [briefId]);
    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'brief.confirmed', subject_type: 'brief', subject_id: briefId, details: {},
    }, client);

    for (const a of applicants) {
      // clock_timestamp, not now(): every row in this transaction would share now(), and the
      // queue runs tasks in created_at order, which must follow the applicant order.
      const { rows: [task] } = await client.query(
        `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label, created_at)
         values ($1, $2, $3, $4, $5, $6, clock_timestamp()) returning id`,
        [companyId, briefId, taskType.id, worker.id, a.id, a.full_name]);
      await logEvent({
        company_id: companyId, actor_type: 'system', kind: 'task.created',
        subject_type: 'task', subject_id: task.id, details: { type: DAY_ONE_TASK.key, subject_ref: a.id },
      }, client);
      await logEvent({
        company_id: companyId, actor_type: 'member', actor_id: memberId, kind: 'task.handed_off',
        subject_type: 'task', subject_id: task.id, details: { type: DAY_ONE_TASK.key, agent_id: worker.id },
      }, client);
    }
    await postMessage(client, {
      companyId, authorType: 'agent', authorId: chief.id,
      body: applicants.length ? LINES.confirmed(applicants.length) : LINES.confirmedNone,
    });
    // Nothing to draft: the brief is complete the moment it is confirmed.
    if (!applicants.length) await maybeCompleteBrief(companyId, briefId, client);
    return applicants.length;
  });
  if (n > 0) kickQueue(companyId);
  return n;
}

/** Retry from an agent_error item: the failed brief goes back to drafting. Runs inside the resolve tx. */
export async function reopenFailedBrief(client, companyId, briefId) {
  const { rows: [brief] } = await client.query(
    'select * from brief where id = $1 and company_id = $2 for update', [briefId, companyId]);
  if (!brief) throw notFound('No such brief.');
  if (brief.state !== 'failed') throw conflict('wrong_state', 'That brief is not waiting for a retry.');
  await lockChief(client, companyId);
  if (await activeBriefExists(client, companyId)) throw conflict('wrong_state', 'A newer brief is already in progress.');
  await client.query(`update brief set state = 'drafting', updated_at = now() where id = $1`, [briefId]);
  return () => track(draftBrief(companyId, briefId), 'brief');
}
