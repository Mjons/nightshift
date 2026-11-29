// The Roster: naming the first specialist. Accepting the roster offer binds one worker to one task
// type. For applicant review the existing Applicant Reader becomes that specialist (renamed); for
// any other type a new worker is made from the Drafter, keeping the trust the Drafter earned there.
import { config, agentConfig } from '../config.js';
import { logEvent } from '../events/log.js';
import { now } from '../clock.js';
import { badRequest } from '../routes/http.js';
import { APPLICANT_TYPE } from './brief.js';
import { usesSampleData } from './company.js';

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
  await client.query(`update task_type set specialist_agent_id = $2 where id = $1`, [taskType.id, agent.id]);

  // Work of this type that has not started moves to the specialist, and so do briefs not yet done.
  await client.query(
    `update task set owner_agent_id = $3 where company_id = $1 and task_type_id = $2 and state in ('queued', 'blocked')`,
    [companyId, taskType.id, agent.id]);
  await client.query(
    `update brief set worker_agent_id = $3, updated_at = now()
      where company_id = $1 and task_type_id = $2 and state in ('drafting', 'draft', 'confirmed')`,
    [companyId, taskType.id, agent.id]);

  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'agent.created', subject_type: 'agent', subject_id: agent.id,
    details: { name, type: taskType.key, specialist: true, from_agent_id: from?.id ?? null },
  }, client);
  return { agent_id: agent.id, name };
}

const isUuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
