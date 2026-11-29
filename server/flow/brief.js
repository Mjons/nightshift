// The brief: the owner's answer (or a Load Map item handed off) becomes a Chief draft, the owner
// edits and confirms it. Confirming an applicant review brief turns it into one task per new
// applicant (Phase 0, High Signal only, and the brief keeps standing). Confirming a brief for a
// Load Map item turns it into exactly one task for that item. Any company that is not the High
// Signal sample starts day one that way too: the first answer becomes a Load Map item, handed off.
import { query, tx, samplePool } from '../db/pool.js';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { now } from '../clock.js';
import { HttpError, conflict, notFound } from '../routes/http.js';
import {
  getCompanyById, getAgents, getOwner, getTaskType, openNeedsYou, postMessage, isHighSignal,
} from './company.js';
import { runAgent, plainError } from './runs.js';
import { validateBriefDraft, BRIEF_FIELDS } from './shapes.js';
import { kickQueue, maybeCompleteBrief } from './queue.js';
import { track } from './background.js';
import { chiefRules } from './rules.js';
import { starterFor } from '../starters.js';

export const LINES = {
  answered: "Let's hand that off. I'll draft the brief.",
  confirmed: (n) => `On it. ${n} applicants. Drafts land in Needs You as they finish.`,
  confirmedNone: 'No new applicants right now. Nothing to draft.',
  confirmedOne: (worker) => `On it. ${worker} has it. The draft lands in Needs You.`,
  draftFailed: "I couldn't draft that brief. It's in Needs You with the reason.",
};

export const APPLICANT_TYPE = 'applicant_review';

export const DAY_ONE_TASK = {
  key: APPLICANT_TYPE,
  label: 'Applicant review',
  description: 'For each new applicant, draft one page that checks the application against the three published entry rules. A person decides. Nothing is sent.',
};

export const GENERAL_TYPE = 'general';

/** The Drafter's catch-all work, and a blank company's day-one task (C.3). */
export const GENERAL_TASK = Object.freeze({
  key: GENERAL_TYPE,
  label: 'General drafting',
  description: 'Draft what the owner described. Nothing is sent to anyone.',
});

const NOT_HIGH_SIGNAL = 'Applicant review is only part of the High Signal sample.';

/** The task description Chief writes a brief for: the applicant task, or a general draft of a type. */
export function taskFor(taskType) {
  if (!taskType || taskType.key === APPLICANT_TYPE) return DAY_ONE_TASK;
  if (taskType.key === GENERAL_TYPE) return { ...GENERAL_TASK };
  const label = taskType.label || 'General drafting';
  return {
    key: taskType.key,
    label,
    description: `Draft ${label.toLowerCase()} for the owner to review. The worker reads and drafts only. A person decides. Nothing is sent.`,
  };
}

// Chief has no tools, so a couple of turns is plenty to produce structured output.
const CHIEF_MAX_TURNS = 4;

/** A brief in one of these states is the one the stage follows. */
export const ACTIVE_STATES = ['drafting', 'draft', 'confirmed', 'completed'];
/** A brief the owner has not confirmed yet. Only one may be in progress at a time. */
export const IN_PROGRESS_STATES = ['drafting', 'draft'];

async function briefExists(client, companyId, states, exceptId = null) {
  const { rows } = await client.query(
    `select 1 from brief where company_id = $1 and state = any($2) and ($3::uuid is null or id <> $3) limit 1`,
    [companyId, states, exceptId]);
  return rows.length > 0;
}

/** Locks Chief's row so two answers (or hand-offs) sent at once cannot both start a brief. */
export async function lockChief(client, companyId) {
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

/** The worker a type's tasks go to: its specialist, else the generalist for its playbook, else the Drafter. */
export async function workerForType(client, companyId, taskType) {
  // Retired agents never take work, so neither path may return one.
  if (taskType?.specialist_agent_id) {
    const { rows } = await client.query(
      'select * from agent where id = $1 and company_id = $2 and not retired', [taskType.specialist_agent_id, companyId]);
    if (rows[0]) return rows[0];
  }
  const { rows } = await client.query(
    `select * from agent where company_id = $1 and kind = 'worker' and playbook = any($2) and not retired
      order by (playbook = $3) desc, specialist, created_at limit 1`,
    [companyId, [taskType?.playbook || 'general-draft', 'general-draft'], taskType?.playbook || 'general-draft']);
  return rows[0] || null;
}

/**
 * A task type by key, made on the fly (general-draft playbook) the first time it is seen. A key
 * from the starters catalog takes the catalog's label and records which starter (and version) it
 * came from. A type made before the catalog keeps its label and is linked the next time it is used.
 */
export async function ensureTaskType(client, companyId, key, label) {
  const starter = starterFor(key);
  await client.query(
    `insert into task_type (company_id, key, label, playbook, starter_key, starter_version, created_at)
     values ($1, $2, $3, 'general-draft', $4, $5, $6)
     on conflict (company_id, key) do update
       set starter_key = excluded.starter_key, starter_version = excluded.starter_version
     where task_type.starter_key is null and excluded.starter_key is not null`,
    [companyId, key, starter ? starter.label : label, starter?.key ?? null, starter?.version ?? null, now()]);
  const { rows: [t] } = await client.query('select * from task_type where company_id = $1 and key = $2', [companyId, key]);
  return t;
}

/**
 * The Load Map hand-off, inside the caller's transaction: a brief in drafting for this item, for
 * the item's type (general when it has none), owned by the type's specialist or the Drafter. The
 * item is marked handed off and Chief says the Phase 0 line. The caller starts draftBrief after
 * commit. `sourceAnswer` overrides what the brief records as its source (default title + detail).
 * -> the brief id
 */
export async function startItemBrief(client, { companyId, memberId, chiefId, item, sourceAnswer }) {
  const key = item.type_key || GENERAL_TYPE;
  const label = item.type_label || (key === GENERAL_TYPE ? GENERAL_TASK.label : item.title.slice(0, 60));
  const taskType = await ensureTaskType(client, companyId, key, label);
  const worker = await workerForType(client, companyId, taskType);
  if (!worker) throw conflict('no_worker', 'There is no worker to take this yet.');
  // Every worker has a rung for every type it runs; a new type starts at Shadow.
  await client.query(
    `insert into trust (company_id, agent_id, task_type_id, rung, streak)
     values ($1, $2, $3, 'shadow', 0) on conflict (agent_id, task_type_id) do nothing`,
    [companyId, worker.id, taskType.id]);

  const source = sourceAnswer ?? (item.detail ? `${item.title}\n\n${item.detail}` : item.title);
  const { rows: [brief] } = await client.query(
    `insert into brief (company_id, task_type_id, created_by_member_id, source_answer, state, load_item_id, worker_agent_id)
     values ($1, $2, $3, $4, 'drafting', $5, $6) returning id`,
    [companyId, taskType.id, memberId, source, item.id, worker.id]);
  await client.query(
    `update load_item set state = 'handed_off', bucket = 'hand_off', brief_id = $2, updated_at = $3 where id = $1`,
    [item.id, brief.id, now()]);
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'loadmap.item_handed_off', subject_type: 'load_item', subject_id: item.id,
    details: { brief_id: brief.id, type: key },
  }, client);
  await postMessage(client, { companyId, authorType: 'agent', authorId: chiefId, body: LINES.answered });
  return brief.id;
}

export const ITEM_TITLE_MAX = 80;

/** A short title from the owner's words: one line, at most 80 characters, cut at a word. */
export function shortTitle(text, max = ITEM_TITLE_MAX) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  // Prefer the first sentence when it fits: "Rewrote the Saturday schedule." reads better than a cut.
  const first = s.match(/^(.{12,}?[.!?])\s/);
  if (first && first[1].length <= max) return first[1].replace(/[.!?]$/, '');
  const room = max - 3; // leave space for "..." so a cut title looks cut on purpose
  const cut = s.slice(0, room + 1);
  const space = cut.lastIndexOf(' ');
  // A single very long word has no place to cut, so it is cut hard.
  const out = space >= Math.floor(room / 3) ? cut.slice(0, space) : s.slice(0, room);
  return (out.replace(/[\s,;:.\-]+$/, '') || s.slice(0, room)) + '...';
}

/** The template's day-one task type key from config. High Signal is applicant review. */
export function dayOneKey(company) {
  const fromConfig = config.templates?.[company?.template]?.day_one_task;
  if (typeof fromConfig === 'string' && fromConfig) return fromConfig;
  return isHighSignal(company) ? APPLICANT_TYPE : GENERAL_TYPE;
}

/**
 * Day one for any company that is not on the High Signal applicant path (C.3): the answer
 * becomes a Load Map item, handed off to the Drafter exactly like a Load Map hand-off.
 * Inside the answer transaction. -> the brief id
 */
async function answerAsHandOff(client, { companyId, memberId, chief, text }) {
  await postMessage(client, { companyId, authorType: 'member', authorId: memberId, body: text });
  const answered = await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'owner.answered', details: { text },
  }, client);
  await unlockModules(client, companyId);
  const at = now();
  const title = shortTitle(text);
  const { rows: [item] } = await client.query(
    `insert into load_item (company_id, title, detail, bucket, type_key, type_label, source, source_event_id,
                            state, created_at, updated_at)
     values ($1, $2, $3, 'hand_off', $4, $5, 'answer', $6, 'open', $7, $7) returning *`,
    [companyId, title, text, GENERAL_TYPE, GENERAL_TASK.label, answered?.id ?? null, at]);
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'loadmap.item_added', subject_type: 'load_item', subject_id: item.id,
    details: { title, bucket: 'hand_off', source: 'answer' },
  }, client);
  return startItemBrief(client, { companyId, memberId, chiefId: chief.id, item, sourceAnswer: text });
}

/** The owner's answer to Chief's first question. Starts the brief draft in the background. */
export async function answerQuestion({ companyId, memberId, text }) {
  const briefId = await tx(async (client) => {
    const chief = await lockChief(client, companyId);
    if (!chief?.name) throw conflict('wrong_stage', 'Name Chief first.');
    if (await briefExists(client, companyId, ACTIVE_STATES)) throw conflict('busy', 'There is already a brief.');
    const company = await getCompanyById(companyId, client);
    // Only the High Signal sample starts with applicant review. Everyone else starts with a
    // general hand-off of what they said, and never touches the sample applications.
    if (!(isHighSignal(company) && dayOneKey(company) === APPLICANT_TYPE)) {
      return answerAsHandOff(client, { companyId, memberId, chief, text });
    }
    const taskType = await getTaskType(companyId, DAY_ONE_TASK.key, client);
    const worker = taskType ? await workerForType(client, companyId, taskType) : null;

    await postMessage(client, { companyId, authorType: 'member', authorId: memberId, body: text });
    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'owner.answered', details: { text },
    }, client);
    await unlockModules(client, companyId);
    const { rows } = await client.query(
      `insert into brief (company_id, task_type_id, created_by_member_id, source_answer, state, worker_agent_id)
       values ($1, $2, $3, $4, 'drafting', $5) returning id`,
      [companyId, taskType?.id ?? null, memberId, text, worker?.id ?? null]);
    await postMessage(client, { companyId, authorType: 'agent', authorId: chief.id, body: LINES.answered });
    return rows[0].id;
  });
  track(draftBrief(companyId, briefId), 'brief');
  return briefId;
}

/** Everything Chief needs to word a brief: the task, the worker's name, and the item if any. */
async function briefInput(company, chief, owner, brief) {
  const [{ rows: [taskType] }, { rows: [worker] }, { rows: [item] }] = await Promise.all([
    query('select * from task_type where id = $1', [brief.task_type_id]),
    query('select name from agent where id = $1', [brief.worker_agent_id]),
    query('select title, detail from load_item where id = $1', [brief.load_item_id]),
  ]);
  const task = taskFor(taskType);
  const fallbackWorker = worker?.name || (await getAgents(company.id)).worker?.name || '';
  const input = {
    owner_name: owner?.name || '',
    chief_name: chief.name,
    company_name: company.name,
    answer: brief.source_answer || '',
    red_lines: company.red_lines || [],
    task,
    // Phase 0 name for the same field. Kept until the Chief prompt reads `task` (Worker 3), then remove.
    day_one_task: task,
    worker_name: fallbackWorker,
    // The owner's standing rules for Chief (Phase 1.6), passed as data.
    rules: await chiefRules(company.id, chief.id),
  };
  if (item) input.item = { title: item.title, detail: item.detail || '' };
  return input;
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
      input: await briefInput(company, chief, owner, brief),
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

/** Confirm the brief. Applicant review: Phase 0 behaviour. Anything else: one task for its item. */
export async function confirmBrief({ companyId, memberId, briefId }) {
  const { rows: [peek] } = await query(
    `select t.key from brief b left join task_type t on t.id = b.task_type_id where b.id = $1 and b.company_id = $2`,
    [briefId, companyId]);
  if (!peek) throw notFound('No such brief.');
  // A brief from before task types were stored is the Phase 0 applicant brief.
  if (!peek.key || peek.key === APPLICANT_TYPE) {
    // Fail closed: only the High Signal sample may read the applications database.
    if (!isHighSignal(await getCompanyById(companyId))) throw conflict('not_available', NOT_HIGH_SIGNAL);
    return confirmApplicantBrief({ companyId, memberId, briefId });
  }
  return confirmItemBrief({ companyId, memberId, briefId });
}

async function lockDraft(client, companyId, briefId) {
  const { rows: [brief] } = await client.query(
    'select * from brief where id = $1 and company_id = $2 for update', [briefId, companyId]);
  if (!brief) throw notFound('No such brief.');
  if (brief.state !== 'draft') throw conflict('wrong_state', 'Only a draft brief can be confirmed.');
  return brief;
}

async function markConfirmed(client, { companyId, memberId, briefId, standing }) {
  await client.query(
    `update brief set state = 'confirmed', standing = $2, confirmed_at = now(), updated_at = now() where id = $1`,
    [briefId, standing]);
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'brief.confirmed', subject_type: 'brief', subject_id: briefId, details: {},
  }, client);
}

async function createTask(client, { companyId, memberId, brief, taskType, agentId, subjectRef, subjectLabel }) {
  // clock_timestamp, not now(): every row in this transaction would share now(), and the
  // queue runs tasks in created_at order, which must follow the applicant order.
  const { rows: [task] } = await client.query(
    `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label, created_at)
     values ($1, $2, $3, $4, $5, $6, clock_timestamp()) returning id`,
    [companyId, brief.id, taskType.id, agentId, subjectRef, subjectLabel]);
  await logEvent({
    company_id: companyId, actor_type: 'system', kind: 'task.created',
    subject_type: 'task', subject_id: task.id, details: { type: taskType.key, subject_ref: subjectRef },
  }, client);
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId, kind: 'task.handed_off',
    subject_type: 'task', subject_id: task.id, details: { type: taskType.key, agent_id: agentId },
  }, client);
  return task;
}

/** Phase 0: one task per new applicant. The brief stays standing so new applicants keep coming in. */
async function confirmApplicantBrief({ companyId, memberId, briefId }) {
  // Read before the transaction: the sample DB is another server and must not hold our locks open.
  const applicants = await newApplicants();
  const n = await tx(async (client) => {
    const brief = await lockDraft(client, companyId, briefId);
    const { chief, worker } = await getAgents(companyId, client);
    const taskType = await getTaskType(companyId, DAY_ONE_TASK.key, client);
    const agentId = taskType.specialist_agent_id || brief.worker_agent_id || worker.id;

    await markConfirmed(client, { companyId, memberId, briefId, standing: true });
    for (const a of applicants) {
      await createTask(client, { companyId, memberId, brief, taskType, agentId, subjectRef: a.id, subjectLabel: a.full_name });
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

/** A brief for one Load Map item: exactly one task, owned by the brief's worker. */
async function confirmItemBrief({ companyId, memberId, briefId }) {
  await tx(async (client) => {
    const brief = await lockDraft(client, companyId, briefId);
    const { chief } = await getAgents(companyId, client);
    const { rows: [taskType] } = await client.query('select * from task_type where id = $1', [brief.task_type_id]);
    // The specialist may have been named after the brief was drafted; it takes the work if so.
    const drafted = brief.worker_agent_id && !taskType.specialist_agent_id
      ? (await client.query('select * from agent where id = $1 and not retired', [brief.worker_agent_id])).rows[0]
      : null;
    const worker = drafted || await workerForType(client, companyId, taskType);
    if (!worker) throw conflict('no_worker', 'There is no worker to take this yet.');
    const { rows: [item] } = await client.query(
      'select id, title from load_item where id = $1 and company_id = $2', [brief.load_item_id, companyId]);

    await markConfirmed(client, { companyId, memberId, briefId, standing: false });
    await createTask(client, {
      companyId, memberId, brief, taskType, agentId: worker.id,
      subjectRef: item?.id ?? brief.id,
      subjectLabel: item?.title ?? (brief.goal || taskType.label).slice(0, 200),
    });
    await postMessage(client, { companyId, authorType: 'agent', authorId: chief.id, body: LINES.confirmedOne(worker.name) });
  });
  kickQueue(companyId);
  return 1;
}

/** Retry from an agent_error item: the failed brief goes back to drafting. Runs inside the resolve tx. */
export async function reopenFailedBrief(client, companyId, briefId) {
  const { rows: [brief] } = await client.query(
    'select * from brief where id = $1 and company_id = $2 for update', [briefId, companyId]);
  if (!brief) throw notFound('No such brief.');
  if (brief.state !== 'failed') throw conflict('wrong_state', 'That brief is not waiting for a retry.');
  await lockChief(client, companyId);
  // The first brief cannot come back once another brief exists. A Load Map brief only waits for
  // the brief in progress, since confirmed briefs keep running beside it.
  const blocking = brief.load_item_id ? IN_PROGRESS_STATES : ACTIVE_STATES;
  if (await briefExists(client, companyId, blocking, briefId)) throw conflict('wrong_state', 'A newer brief is already in progress.');
  await client.query(`update brief set state = 'drafting', updated_at = now() where id = $1`, [briefId]);
  return () => track(draftBrief(companyId, briefId), 'brief');
}
