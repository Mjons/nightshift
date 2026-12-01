// The work slice of State (P1.6): is the daily question open, the Load Map (null while locked),
// and every worker with its rung for each type of work it runs.
// Phase 1.9: whether the owner can make an agent of their own (can_make_agent), and which workers
// run on the owner's own instructions (custom).
import { query } from '../db/pool.js';
import { isHighSignal } from './company.js';
import { rosterOpen } from './roster.js';
import { dailyQuestionOpen } from './daily.js';
import { listItems, loadMapStatus } from './loadmap.js';
import { loadMapCounts } from './chat.js';

/** Every worker (never Chief, never a retired one), oldest first, with rungs from the trust table. */
export async function listAgents(companyId) {
  const [{ rows: agents }, { rows: trust }] = await Promise.all([
    query(
      `select a.id, a.name, a.specialist, a.status, (a.instructions is not null) as custom,
              t.key as type_key, t.label as type_label,
              (select count(*)::int from task k where k.owner_agent_id = a.id and k.result is not null) as tasks_done
         from agent a left join task_type t on t.id = a.task_type_id
        where a.company_id = $1 and a.kind = 'worker' and not a.retired
        order by a.created_at, a.id`, [companyId]),
    query(
      `select r.agent_id, t.key as type_key, t.label as type_label, r.rung, r.streak
         from trust r join task_type t on t.id = r.task_type_id
        where r.company_id = $1
        order by t.created_at, t.key`, [companyId]),
  ]);
  return agents.map((a) => ({
    id: a.id,
    name: a.name,
    specialist: a.specialist === true,
    // Runs on the owner's own instructions (Phase 1.9).
    custom: a.custom === true,
    type: a.type_key ? { key: a.type_key, label: a.type_label } : null,
    status: a.status,
    // Results produced so far, so the map can show an agent once it has done any work.
    tasks_done: a.tasks_done,
    rungs: trust.filter((r) => r.agent_id === a.id)
      .map(({ type_key, type_label, rung, streak }) => ({ type_key, type_label, rung, streak })),
  }));
}

export async function loadMapState(companyId) {
  if ((await loadMapStatus(companyId)) !== 'unlocked') return null;
  const [items, counts] = await Promise.all([listItems(companyId), loadMapCounts(companyId)]);
  return { items, counts };
}

/**
 * True when the owner may make an agent of their own here: the Roster is open, and the company is
 * not the High Signal sample and not archived. Being at the most agents still shows New agent; the
 * form then says why it cannot make one (GET /api/agents/new).
 */
export async function canMakeAgent(company) {
  if (!company?.id || isHighSignal(company) || company.archived_at) return false;
  return rosterOpen({ query }, company.id);
}

export async function workState(company, session, base) {
  const cid = company.id;
  const [day_question_open, load_map, agents, can_make_agent] = await Promise.all([
    dailyQuestionOpen(cid),
    loadMapState(cid),
    listAgents(cid),
    canMakeAgent(company),
  ]);
  return { day_question_open, load_map, agents, can_make_agent };
}
