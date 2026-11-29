// The owner's standing rules for an agent ("Your rules" in its settings, and "Always do this" on a
// send-back). One row per rule in agent_rule, for one kind of work or for all the agent's work,
// so a later phase can gather them into Notes without redoing them (DECISIONS.md #49).
// Rules reach the agent's runs as data, after its red lines and inside the permission gate: a rule
// can narrow what an agent does, never widen it. Removing a rule marks it removed; nothing is deleted.
import { query } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { now } from '../clock.js';
import { badRequest, conflict, notFound } from '../routes/http.js';

/** At most this many active rules per agent and kind of work (all its work counts as one kind). */
export const RULES_PER_KIND = 10;
/** Characters per rule, after spaces are tidied. */
export const RULE_MAX = 300;

const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const runner = (client) => (client ? client.query.bind(client) : query);

/**
 * A rule's text: control characters dropped, every run of spaces and line breaks made one space,
 * 1 to 300 characters. `tooLong` is the message when it is longer (the send-back says more).
 */
export function cleanRuleText(raw, { tooLong } = {}) {
  if (typeof raw !== 'string') throw badRequest('Write the rule.');
  const text = raw.replace(CONTROL, '').replace(/\s+/g, ' ').trim();
  if (!text) throw badRequest('Write the rule.');
  if (text.length > RULE_MAX) throw badRequest(tooLong || `A rule can be at most ${RULE_MAX} characters.`);
  return text;
}

/** Plain words for the kind of work a rule covers. */
const kindWords = (typeLabel) => (typeLabel ? `on ${String(typeLabel).toLowerCase()}` : 'for all its work');

/**
 * Adds one rule, inside the caller's transaction. The agent row is locked, so two adds at once
 * cannot both slip under the cap. A rule already there (same words, any case, same kind of work)
 * is not added twice: -> { rule, added: false }. Otherwise logs agent.rule_added -> { rule, added: true }.
 */
export async function addRule(client, { companyId, agentId, taskTypeId = null, text, source, sourceTaskId = null, memberId = null, tooLong }) {
  if (!['send_back', 'owner'].includes(source)) throw new Error(`unknown rule source ${source}`);
  const clean = cleanRuleText(text, { tooLong });
  const { rows: [agent] } = await client.query(
    'select id, kind, retired from agent where id = $1 and company_id = $2 for update', [agentId, companyId]);
  if (!agent || agent.retired) throw notFound('No such agent.');
  let type = null;
  if (taskTypeId) {
    if (agent.kind === 'chief') throw badRequest("Chief's rules cover all its work.");
    ({ rows: [type] } = await client.query(
      'select id, key, label from task_type where id = $1 and company_id = $2', [taskTypeId, companyId]));
    if (!type) throw notFound('That kind of work is not known here.');
  }

  const { rows: same } = await client.query(
    `select * from agent_rule
      where company_id = $1 and agent_id = $2 and removed_at is null
        and task_type_id is not distinct from $3::uuid
      order by created_at, id`, [companyId, agentId, type?.id ?? null]);
  const dup = same.find((r) => r.text.toLowerCase() === clean.toLowerCase());
  if (dup) return { rule: dup, added: false };
  if (same.length >= RULES_PER_KIND) {
    throw conflict('too_many_rules',
      `This agent already has ${RULES_PER_KIND} rules ${kindWords(type?.label)}. Remove one in its settings first.`);
  }

  const at = now();
  const { rows: [rule] } = await client.query(
    `insert into agent_rule (company_id, agent_id, task_type_id, text, source, source_task_id, created_by, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8) returning *`,
    [companyId, agentId, type?.id ?? null, clean, source,
      UUID.test(String(sourceTaskId || '')) ? sourceTaskId : null, memberId, at]);
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'agent.rule_added', subject_type: 'agent', subject_id: agentId,
    details: { agent_id: agentId, type: type?.key ?? null, source, rule_id: rule.id, text: clean },
  }, client);
  return { rule, added: true };
}

/**
 * Marks one rule removed (never deletes it) and logs agent.rule_removed. Removing a rule that is
 * already removed does nothing. 404 for a rule of another agent or company.
 */
export async function removeRule(client, { companyId, agentId, ruleId, memberId = null }) {
  const { rows: [rule] } = await client.query(
    `select r.*, tt.key as type_key from agent_rule r left join task_type tt on tt.id = r.task_type_id
      where r.id = $1 and r.company_id = $2 and r.agent_id = $3 for update of r`, [ruleId, companyId, agentId]);
  if (!rule) throw notFound('No such rule.');
  if (rule.removed_at) return false;
  await client.query('update agent_rule set removed_at = $2, removed_by = $3 where id = $1', [rule.id, now(), memberId]);
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'agent.rule_removed', subject_type: 'agent', subject_id: agentId,
    details: { agent_id: agentId, type: rule.type_key ?? null, source: rule.source, rule_id: rule.id, text: rule.text },
  }, client);
  return true;
}

/** Every active rule of one agent, all-work rules first, then by kind of work, oldest first. */
export async function activeRules(companyId, agentId, client) {
  const { rows } = await runner(client)(
    `select r.id, r.text, r.source, r.created_at, tt.key as type_key, tt.label as type_label
       from agent_rule r left join task_type tt on tt.id = r.task_type_id
      where r.company_id = $1 and r.agent_id = $2 and r.removed_at is null
      order by (r.task_type_id is not null), tt.label, r.created_at, r.id`, [companyId, agentId]);
  return rows;
}

/**
 * The rules a worker run of one kind of work gets: its all-work rules, then that kind's rules.
 * Plain strings, at most two full sets. The prompt passes them as data.
 */
export async function rulesForRun(companyId, agentId, taskTypeId, client) {
  const { rows } = await runner(client)(
    `select text from agent_rule
      where company_id = $1 and agent_id = $2 and removed_at is null
        and (task_type_id is null or task_type_id = $3)
      order by (task_type_id is not null), created_at, id
      limit $4`, [companyId, agentId, taskTypeId, RULES_PER_KIND * 2]);
  return rows.map((r) => r.text);
}

/** Chief's rules (all its work), for its chat and brief runs. */
export async function chiefRules(companyId, chiefId, client) {
  if (!chiefId) return [];
  const { rows } = await runner(client)(
    `select text from agent_rule
      where company_id = $1 and agent_id = $2 and removed_at is null and task_type_id is null
      order by created_at, id limit $3`, [companyId, chiefId, RULES_PER_KIND]);
  return rows.map((r) => r.text);
}
