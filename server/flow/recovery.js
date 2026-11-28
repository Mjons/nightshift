// Startup recovery. A crash can leave a task marked running and an agent marked busy;
// neither is true after a restart, so both are put back before the queue resumes.
// Every company is put right; only active (not archived) companies resume work (M.3).
import { query, tx } from '../db/pool.js';
import { agentConfig } from '../config.js';
import { getAgents } from './company.js';
import { checkSpend } from './spend.js';
import { kickQueue } from './queue.js';
import { spendCapsJson } from './companies.js';

async function recoverCompany(company) {
  await tx(async (client) => {
    await client.query(
      `update task set state = 'queued', started_at = null where company_id = $1 and state = 'running'`, [company.id]);
    await client.query(`update agent set status = 'idle' where company_id = $1 and status <> 'paused'`, [company.id]);

    // Config is the source of truth for models and caps; the DB copy is for display and joins.
    const { rows: agents } = await client.query('select id, playbook from agent where company_id = $1', [company.id]);
    for (const a of agents) {
      const c = agentConfig(a.playbook);
      if (c.model || c.daily_cap_usd !== undefined) {
        await client.query(
          `update agent set model = coalesce($2, model), daily_cap_usd = coalesce($3, daily_cap_usd) where id = $1`,
          [a.id, c.model ?? null, c.daily_cap_usd ?? null]);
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
