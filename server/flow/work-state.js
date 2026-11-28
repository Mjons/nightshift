// The work slice of State (P1.6): is the daily question open, the Load Map (null while locked),
// and every worker with its rung for each type of work it runs.
import { query } from '../db/pool.js';
import { dailyQuestionOpen } from './daily.js';
import { listItems, loadMapStatus } from './loadmap.js';
import { loadMapCounts } from './chat.js';

/** Every worker (never Chief, never a retired one), oldest first, with rungs from the trust table. */
export async function listAgents(companyId) {
  const [{ rows: agents }, { rows: trust }] = await Promise.all([
    query(
      `select a.id, a.name, a.specialist, a.status, t.key as type_key, t.label as type_label,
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

export async function workState(company, session, base) {
  const cid = company.id;
  const [day_question_open, load_map, agents] = await Promise.all([
    dailyQuestionOpen(cid),
    loadMapState(cid),
    listAgents(cid),
  ]);
  return { day_question_open, load_map, agents };
}
