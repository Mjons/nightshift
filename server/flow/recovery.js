// Startup recovery. A crash can leave a task marked running and an agent marked busy;
// neither is true after a restart, so both are put back before the queue resumes.
// Every company is put right; only active (not archived) companies resume work (M.3).
import { query, tx } from '../db/pool.js';
import { agentConfig, config } from '../config.js';
import { getAgents } from './company.js';
import { checkSpend } from './spend.js';
import { kickQueue } from './queue.js';
import { spendCapsJson } from './companies.js';

async function recoverCompany(company) {
  await tx(async (client) => {
    await client.query(
      `update task set state = 'queued', started_at = null where company_id = $1 and state = 'running'`, [company.id]);
    await client.query(`update agent set status = 'idle' where company_id = $1 and status <> 'paused'`, [company.id]);

    // Config is the source of truth for caps. The model is the owner's choice since Phase 1.6
    // (agent settings), so a restart keeps it; config only fills a model that is missing or is not
    // on models.allowed any more.
    const allowed = new Set((Array.isArray(config.models?.allowed) ? config.models.allowed : [])
      .map((m) => m && m.id).filter((id) => typeof id === 'string'));
    const { rows: agents } = await client.query('select id, playbook, model from agent where company_id = $1', [company.id]);
    for (const a of agents) {
      const c = agentConfig(a.playbook);
      const keepModel = typeof a.model === 'string' && allowed.has(a.model);
      const model = keepModel ? null : (c.model ?? null);
      if (model || c.daily_cap_usd !== undefined) {
        await client.query(
          `update agent set model = coalesce($2, model), daily_cap_usd = coalesce($3, daily_cap_usd) where id = $1`,
          [a.id, model, c.daily_cap_usd ?? null]);
      }
    }
    await client.query(`update company set spend_caps = $2 where id = $1`, [company.id, spendCapsJson()]);
  });
  if (company.archived_at) return false;

  // Resume only if a run would actually be allowed; otherwise the first task would just be
  // refused again and log another cap hit.
  const { worker } = await getAgents(company.id);
  const check = worker ? await checkSpend(company, worker) : { blocked: true };
  if (check.blocked) return false;
  // Tasks parked by yesterday's cap get a fresh day's budget.
  await query(`update task set state = 'queued' where company_id = $1 and state = 'blocked'`, [company.id]);
  const { rows } = await query(`select 1 from task where company_id = $1 and state = 'queued' limit 1`, [company.id]);
  if (rows.length) kickQueue(company.id);
  return rows.length > 0;
}

export async function recover() {
  const { rows: companies } = await query('select * from company order by created_at, id');
  let resumed = false;
  for (const company of companies) {
    if (await recoverCompany(company)) resumed = true;
  }
  return { resumed };
}
