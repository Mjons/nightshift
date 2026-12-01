// The Roster: naming the first specialist. Accepting the roster offer binds one worker to one task
// type. For applicant review the existing Applicant Reader becomes that specialist (renamed); for
// any other type a new worker is made from the Drafter, keeping the trust the Drafter earned there.
//
// Phase 1.9: once the Roster is open the owner can also make an agent of their own (a name, the
// kind of work it owns, a model and their own instructions). The checks and lookups it shares with
// the Roster live here; making it is createCustomAgent in agent-settings.js.
import { config, agentConfig } from '../config.js';
import { logEvent } from '../events/log.js';
import { now } from '../clock.js';
import { HttpError, badRequest, conflict } from '../routes/http.js';
import { APPLICANT_TYPE, GENERAL_TYPE } from './brief.js';
import { usesSampleData, isHighSignal } from './company.js';
import { starterFor, starterForText } from '../starters.js';
import { INSTRUCTIONS_MAX } from '../agents/prompts.js';

export const NAME_MAX = 24;
const CONTROL = /[\u0000-\u001F\u007F]/;

/**
 * Checks an agent name: 1 to 24 characters, one line, not used by another agent here (any case).
 * The Roster counts retired agents too; renaming in agent settings (activeOnly) counts only the
 * agents the owner can see, so a hidden retired agent never blocks a name.
 */
export async function checkName(client, companyId, raw, exceptAgentId = null, { activeOnly = false, empty = 'Give your specialist a name.' } = {}) {
  if (typeof raw !== 'string') throw badRequest(empty);
  const name = raw.trim();
  if (!name) throw badRequest(empty);
  if (name.length > NAME_MAX) throw badRequest(`A name can be at most ${NAME_MAX} characters.`);
  if (CONTROL.test(name)) throw badRequest('That name has characters that are not allowed.');
  const { rows } = await client.query(
    `select 1 from agent where company_id = $1 and lower(name) = lower($2) and ($3::uuid is null or id <> $3)
        and (not $4::boolean or not retired) limit 1`,
    [companyId, name, exceptAgentId, activeOnly]);
  if (rows.length) throw badRequest('Another agent already has that name.');
  return name;
}

function subjectOf(offer) {
  const s = offer?.subject;
  if (typeof s === 'string') {
    try { return JSON.parse(s); } catch { return {}; }
  }
  return s && typeof s === 'object' ? s : {};
}

/**
 * Accept effect for the roster offer. Runs inside the guide engine's transaction.
 * offer.subject = { type, agent_id, count }; tweak.name is the specialist's name.
 */
export async function createSpecialist(client, { company, offer, tweak, memberId } = {}) {
  const companyId = company.id;
  const subject = subjectOf(offer);
  const { rows: [taskType] } = await client.query(
    'select * from task_type where company_id = $1 and key = $2 for update', [companyId, subject.type]);
  if (!taskType) throw badRequest('That kind of work is not known here.');
  if (taskType.specialist_agent_id) throw badRequest('That work already has a specialist.');

  if (taskType.key === APPLICANT_TYPE) {
    // The Applicant Reader exists (unretired) only in the High Signal sample.
    if (!(await usesSampleData(company, client))) throw badRequest('Applicant review is only part of the High Signal sample.');
    return promoteReader(client, { companyId, taskType, tweak, memberId });
  }
  return newSpecialist(client, { companyId, taskType, subject, tweak, memberId });
}

/** Applicant review: the Applicant Reader becomes the specialist under its new name. */
async function promoteReader(client, { companyId, taskType, tweak, memberId }) {
  const { rows: [reader] } = await client.query(
    `select * from agent where company_id = $1 and kind = 'worker' and playbook = 'applicant-review' and not retired
      order by created_at limit 1 for update`, [companyId]);
  if (!reader) throw badRequest('There is no Applicant Reader to name.');
  const name = await checkName(client, companyId, tweak?.name, reader.id);
  await client.query(
    `update agent set name = $2, specialist = true, task_type_id = $3 where id = $1`, [reader.id, name, taskType.id]);
  await client.query(`update task_type set specialist_agent_id = $2 where id = $1`, [taskType.id, reader.id]);
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'agent.renamed', subject_type: 'agent', subject_id: reader.id, details: { from: reader.name, to: name },
  }, client);
  return { agent_id: reader.id, name };
}

/** Any other type: a new worker that inherits the Drafter's rung and streak for that type. */
async function newSpecialist(client, { companyId, taskType, subject, tweak, memberId }) {
  const name = await checkName(client, companyId, tweak?.name);
  const { rows: [from] } = await client.query(
    `select * from agent where company_id = $1 and kind = 'worker' and (id = $2::uuid or playbook = 'general-draft')
        and not retired
      order by (id = $2::uuid) desc, specialist, created_at limit 1`,
    [companyId, isUuid(subject.agent_id) ? subject.agent_id : null]);
  const playbook = 'general-draft';
  const ac = agentConfig(playbook);
  const { rows: [agent] } = await client.query(
    `insert into agent (company_id, kind, name, playbook, model, daily_cap_usd, specialist, task_type_id)
     values ($1, 'worker', $2, $3, $4, $5, true, $6) returning *`,
    [companyId, name, playbook, ac.model || from?.model || 'claude-sonnet-5-5',
      ac.daily_cap_usd ?? from?.daily_cap_usd ?? null, taskType.id]);

  const { rows: [trust] } = from
    ? await client.query('select rung, streak from trust where agent_id = $1 and task_type_id = $2', [from.id, taskType.id])
    : { rows: [] };
  await client.query(
    `insert into trust (company_id, agent_id, task_type_id, rung, streak, updated_at)
     values ($1, $2, $3, $4, $5, $6)`,
    [companyId, agent.id, taskType.id, trust?.rung || config.trust?.rungs?.[0] || 'shadow', trust?.streak ?? 0, now()]);
  await bindSpecialist(client, { companyId, taskType, agentId: agent.id });

  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'agent.created', subject_type: 'agent', subject_id: agent.id,
    details: { name, type: taskType.key, specialist: true, from_agent_id: from?.id ?? null },
  }, client);
  return { agent_id: agent.id, name };
}

/**
 * Makes an agent the one that owns a kind of work: the type points at it, and work of that type
 * that has not started moves to it, and so do briefs not yet done. Shared by the Roster's
 * specialist and the owner's own agents (Phase 1.9).
 */
export async function bindSpecialist(client, { companyId, taskType, agentId }) {
  await client.query(`update task_type set specialist_agent_id = $2 where id = $1`, [taskType.id, agentId]);
  await client.query(
    `update task set owner_agent_id = $3 where company_id = $1 and task_type_id = $2 and state in ('queued', 'blocked')`,
    [companyId, taskType.id, agentId]);
  await client.query(
    `update brief set worker_agent_id = $3, updated_at = now()
      where company_id = $1 and task_type_id = $2 and state in ('drafting', 'draft', 'confirmed')`,
    [companyId, taskType.id, agentId]);
}

const isUuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

// ---- your own agents (Phase 1.9) ---------------------------------------------------------------

export const KIND_MAX = 60;
export { INSTRUCTIONS_MAX };
const DEFAULT_MAX_AGENTS = 10;
/** Kinds of work that can never have an agent of the owner's own: the Drafter's and the sample's. */
const RESERVED = new Set([GENERAL_TYPE, APPLICANT_TYPE]);
const TYPE_KEY = /^[a-z0-9_]{1,60}$/;
// Typed text may keep line breaks and tabs; nothing else below a space.
const TEXT_CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F]/;

/** Why the High Signal sample answers 403 highsignal to making an agent or changing instructions. */
export const HIGHSIGNAL_AGENTS_MESSAGE = 'The High Signal sample keeps the agents it has. Make your own agents in a company of your own.';

/** The most non-retired workers a company may have (config roster.max_agents, default 10). */
export function maxAgents() {
  const n = Number(config.roster?.max_agents);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_AGENTS;
}

/** Non-retired workers in the company: the Drafter, specialists and the owner's own agents. */
export async function countWorkers(client, companyId) {
  const { rows: [r] } = await client.query(
    `select count(*)::int as n from agent where company_id = $1 and kind = 'worker' and not retired`, [companyId]);
  return r.n;
}

/** True when the Roster is open for the company. */
export async function rosterOpen(client, companyId) {
  const { rows: [m] } = await client.query(
    `select status from module_state where company_id = $1 and module = 'roster'`, [companyId]);
  return m?.status === 'unlocked';
}

/**
 * Who may make an agent here: never the High Signal sample (or anything on its data), never an
 * archived company, and only once the Roster is open. Throws the HttpError to answer with.
 */
export async function checkCanMakeAgent(client, company) {
  if (!company) throw new HttpError(404, 'not_found', 'Not found.');
  if (isHighSignal(company) || (await usesSampleData(company, client))) {
    throw new HttpError(403, 'highsignal', HIGHSIGNAL_AGENTS_MESSAGE);
  }
  if (company.archived_at) throw conflict('archived', 'This company is archived. Restore it first.');
  if (!(await rosterOpen(client, company.id))) throw new HttpError(403, 'locked', 'Roster is not open yet. Ask Chief for it.');
}

/** The owner's words for a kind of work as a key: lower_snake, a to z and 0 to 9, at most 60. */
export function kindSlug(words) {
  return String(words || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    .slice(0, KIND_MAX).replace(/_+$/, '');
}

/** The owner's words, tidied: one line, single spaces, lower case. Throws 400 when unusable. */
function tidyKind(raw) {
  if (typeof raw !== 'string') throw badRequest('Say what kind of work it owns, in your own words.');
  if (TEXT_CONTROL.test(raw)) throw badRequest('That kind of work has characters that are not allowed.');
  const words = raw.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!words) throw badRequest('Say what kind of work it owns, in your own words.');
  if (words.length > KIND_MAX) throw badRequest(`Say the kind of work in at most ${KIND_MAX} characters.`);
  return words;
}

/** 409 has_specialist, naming the agent that owns the work. */
async function refuseHasSpecialist(client, companyId, taskType) {
  const { rows: [a] } = await client.query(
    'select name from agent where id = $1 and company_id = $2', [taskType.specialist_agent_id, companyId]);
  const who = a?.name ? `${a.name} already owns` : 'An agent already owns';
  throw conflict('has_specialist', `${who} ${taskType.label || 'that kind of work'}. Pick a different kind of work.`);
}

/**
 * Which kind of work the new agent owns. Exactly one of `typeKey` (a kind this company already
 * has) or `kind` (the owner's own words). For words, a starter that matches them wins (its key);
 * else the words become a key. Reads only: nothing is made here.
 * -> { key, label, starter: starter row | null, taskType: row | null }
 * Throws 400 for a bad or reserved kind, 409 `has_specialist` when it already has its own agent.
 * Pass `lock` inside a transaction to lock the task type row.
 */
export async function resolveKind(client, companyId, { typeKey, kind } = {}, { lock = false } = {}) {
  const hasKey = typeKey !== undefined && typeKey !== null && typeKey !== '';
  const hasWords = kind !== undefined && kind !== null && kind !== '';
  if (hasKey === hasWords) {
    throw badRequest(hasKey
      ? 'Pick a kind of work or describe it in your own words, not both.'
      : 'Pick a kind of work or describe it in your own words.');
  }
  let key;
  let words = null;
  let starter = null;
  if (hasKey) {
    if (typeof typeKey !== 'string' || !TYPE_KEY.test(typeKey)) throw badRequest('That kind of work is not known here.');
    key = typeKey;
  } else {
    words = tidyKind(kind);
    starter = starterForText(words);
    key = starter ? starter.key : kindSlug(words);
    if (!key) throw badRequest('Describe the kind of work in words, for example "parent emails".');
  }
  if (RESERVED.has(key)) {
    throw badRequest(key === GENERAL_TYPE
      ? 'The Drafter already does general work. Name the one kind of work this agent owns.'
      : 'Applicant review belongs to the High Signal sample. Name a different kind of work.');
  }
  const { rows: [taskType] } = await client.query(
    `select * from task_type where company_id = $1 and key = $2${lock ? ' for update' : ''}`, [companyId, key]);
  if (hasKey && !taskType) throw badRequest('That kind of work is not known here.');
  if (taskType?.specialist_agent_id) await refuseHasSpecialist(client, companyId, taskType);
  if (hasKey) starter = taskType.starter_key ? starterFor(taskType.starter_key) : null;
  // The company's own label wins, then the catalog's, then the owner's words (as ensureTaskType does).
  const label = (taskType?.label || starter?.label || words || key).slice(0, KIND_MAX);
  return { key, label, starter, taskType: taskType || null };
}

/**
 * The owner's instructions for an agent, checked: text, 1 to 4000 characters once trimmed, line
 * breaks and tabs allowed, no other control characters. Windows line breaks become plain ones.
 */
export function checkInstructions(raw) {
  if (typeof raw !== 'string') throw badRequest('Write its instructions.');
  const text = raw.replace(/\r\n?/g, '\n').trim();
  if (!text) throw badRequest('Write its instructions.');
  if (text.length > INSTRUCTIONS_MAX) throw badRequest(`Instructions can be at most ${INSTRUCTIONS_MAX} characters.`);
  if (TEXT_CONTROL.test(text)) throw badRequest('The instructions have characters that are not allowed.');
  return text;
}

/**
 * A plain starting text for the instructions, for the owner to change. For a kind of work from the
 * catalog it is built from the starter's about line and brief; otherwise a short general one that
 * names the work. No headings and no markdown: it is the owner's text from here on.
 */
export function startingInstructions({ label, starter }) {
  const work = String(label || 'this').trim();
  if (starter) {
    return [
      `You handle ${work} work for me. ${starter.about}`,
      `The goal: ${starter.brief.goal}`,
      `A good draft: ${starter.brief.done_looks_like}`,
      `Limits: ${starter.brief.limits}`,
    ].join('\n');
  }
  return [
    `You handle ${work} work for me.`,
    `The goal: a first draft of each piece of ${work} work I hand you, ready for me to check and use.`,
    'A good draft: short and plain, in my words where you can find them, with anything you could not check marked [check].',
    'Limits: draft only. Nothing is sent to anyone.',
  ].join('\n');
}
