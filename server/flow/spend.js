// Daily spend caps. "Today" is the company's local day, so a Toronto owner's cap resets at
// Toronto midnight, not UTC midnight. Spend is read back from the event log, which is the
// single record of every run's cost: there is no separate counter to drift out of sync.
// "Today" comes from the one clock (server/clock.js), so a fake clock moves the cap day too.
import { query, tx } from '../db/pool.js';
import { config, agentConfig } from '../config.js';
import { logEvent } from '../events/log.js';
import { now as clockNow } from '../clock.js';
import { openNeedsYou } from './company.js';

const round6 = (n) => Math.round(n * 1e6) / 1e6;

function partsIn(timeZone, date) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

/** How far the zone's wall clock is ahead of UTC at `date`, in ms. */
function offsetMs(timeZone, date) {
  const p = partsIn(timeZone, date);
  const wallAsUtc = Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi, p.s);
  return wallAsUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** The instant local midnight began today in `timeZone`. Falls back to UTC for an unknown zone. */
export function localMidnight(timeZone, now = clockNow()) {
  let zone = timeZone;
  try { partsIn(zone, now); } catch { zone = 'UTC'; }
  const p = partsIn(zone, now);
  const midnightWall = Date.UTC(p.y, p.m - 1, p.d);
  // First guess uses the offset now; the second pass uses the offset at midnight itself,
  // which differs on days the clocks change.
  let t = midnightWall - offsetMs(zone, now);
  t = midnightWall - offsetMs(zone, new Date(t));
  return new Date(t);
}

function baseCaps(agent) {
  const company = Number(config.spend?.company_daily_cap_usd);
  const total = Number(config.spend?.total_daily_cap_usd);
  const fromConfig = agent ? agentConfig(agent.playbook).daily_cap_usd : undefined;
  const agentCap = Number(fromConfig ?? agent?.daily_cap_usd);
  return {
    company: Number.isFinite(company) ? company : Infinity,
    agent: Number.isFinite(agentCap) ? agentCap : Infinity,
    total: Number.isFinite(total) ? total : Infinity,
  };
}

/** -> { since, company_usd, agent_usd, raised_usd } for the company's local today. */
export async function spendToday(company, agentId = null, client) {
  const since = localMidnight(company.timezone, clockNow());
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `select coalesce(sum(cost_usd), 0) as company_usd,
            coalesce(sum(cost_usd) filter (where actor_type = 'agent' and actor_id = $3), 0) as agent_usd,
            coalesce(sum((details->>'amount_usd')::numeric)
                     filter (where kind = 'spend.cap_raised' and coalesce(details->>'scope', '') <> 'total'), 0) as raised_usd
       from event
      where company_id = $1 and ts >= $2`,
    [company.id, since, agentId],
  );
  return {
    since,
    company_usd: Number(rows[0].company_usd),
    agent_usd: Number(rows[0].agent_usd),
    raised_usd: Number(rows[0].raised_usd),
  };
}

/**
 * Spend of all the owner's companies together today, each company on its own local day (M.4).
 * "The owner's companies" are those whose owner is linked to the account, plus the one asked
 * about. Every raise lifts the total by its amount: a company raise lets that company spend more,
 * which the total must allow too, and a raise of the total (scope 'total') lifts only the total.
 * -> { today_usd, raised_usd }
 */
export async function totalToday(company, client) {
  const run = client ? client.query.bind(client) : query;
  const { rows: cos } = await run(
    `select c.id, c.timezone from company c
      where c.id = $1
         or exists (select 1 from member m where m.company_id = c.id and m.role = 'owner' and m.account_id is not null)`,
    [company.id]);
  const at = clockNow();
  const { rows: [r] } = await run(
    `select coalesce(sum(e.cost_usd), 0) as spent,
            coalesce(sum((e.details->>'amount_usd')::numeric) filter (where e.kind = 'spend.cap_raised'), 0) as raised
       from unnest($1::uuid[], $2::timestamptz[]) as w(cid, since)
       join event e on e.company_id = w.cid and e.ts >= w.since`,
    [cos.map((c) => c.id), cos.map((c) => localMidnight(c.timezone, at))]);
  return { today_usd: Number(r.spent), raised_usd: Number(r.raised) };
}

/** The total numbers for State (M.4): { total_today_usd, total_cap_usd }. */
export async function totalSpend(company, client) {
  const t = await totalToday(company, client);
  return { total_today_usd: round6(t.today_usd), total_cap_usd: round6(baseCaps(null).total + t.raised_usd) };
}

/** Company-level numbers for the spend counter in State. */
export async function companySpend(company, client) {
  const s = await spendToday(company, null, client);
  return { today_usd: round6(s.company_usd), cap_usd: round6(baseCaps(null).company + s.raised_usd) };
}

/**
 * The check before every run. A raise lifts the company cap and every agent cap by the same
 * amount, for today only (raises are summed from today's events). All companies together also
 * stay under the total cap (M.4).
 * -> { blocked, scope, today_usd, cap_usd, agent_*, company_*, total_*, max_budget_usd }
 */
export async function checkSpend(company, agent, client) {
  const [s, t] = await Promise.all([spendToday(company, agent.id, client), totalToday(company, client)]);
  const caps = baseCaps(agent);
  const agentCap = caps.agent + s.raised_usd;
  const companyCap = caps.company + s.raised_usd;
  const totalCap = caps.total + t.raised_usd;
  const out = {
    agent_today_usd: round6(s.agent_usd), agent_cap_usd: round6(agentCap),
    company_today_usd: round6(s.company_usd), company_cap_usd: round6(companyCap),
    total_today_usd: round6(t.today_usd), total_cap_usd: round6(totalCap),
    blocked: false, scope: null, today_usd: null, cap_usd: null,
  };
  if (s.agent_usd >= agentCap) {
    Object.assign(out, { blocked: true, scope: 'agent', today_usd: out.agent_today_usd, cap_usd: out.agent_cap_usd });
  } else if (s.company_usd >= companyCap) {
    Object.assign(out, { blocked: true, scope: 'company', today_usd: out.company_today_usd, cap_usd: out.company_cap_usd });
  } else if (t.today_usd >= totalCap) {
    Object.assign(out, { blocked: true, scope: 'total', today_usd: out.total_today_usd, cap_usd: out.total_cap_usd });
  }
  const perRun = Number(config.spend?.per_run_max_usd);
  out.max_budget_usd = out.blocked ? 0 : round6(Math.max(0, Math.min(
    Number.isFinite(perRun) ? perRun : Infinity,
    agentCap - s.agent_usd,
    companyCap - s.company_usd,
    totalCap - t.today_usd,
  )));
  return out;
}

/**
 * A run was refused by the cap: log it, park the task as blocked, and make sure exactly one
 * spend_cap item is open. The advisory lock stops two refusals racing into two items.
 * -> the open spend_cap item (new or existing)
 */
export async function recordCapHit({ company, agent, check, taskId = null }) {
  return tx(async (client) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', ['spend_cap:' + company.id]);
    const details = { scope: check.scope, today_usd: check.today_usd, cap_usd: check.cap_usd };
    if (check.scope === 'agent') details.agent_id = agent.id;
    if (taskId) details.task_id = taskId;
    await logEvent({ company_id: company.id, actor_type: 'system', kind: 'spend.cap_hit', details }, client);
    if (taskId) {
      await client.query(
        `update task set state = 'blocked', block_reason = 'spend_cap', started_at = null
          where id = $1 and company_id = $2 and state in ('queued', 'running')`,
        [taskId, company.id]);
    }
    const { rows } = await client.query(
      `select * from needs_you where company_id = $1 and kind = 'spend_cap' and state = 'open' limit 1`,
      [company.id]);
    if (rows[0]) return rows[0];
    const step = Number(config.spend?.raise_step_usd) || 0;
    const then = `Raise it by $${step.toFixed(2)} for today, or wait until tomorrow. Paused work picks up after a raise.`;
    let message;
    if (check.scope === 'total') {
      message = `All your companies together reached $${check.cap_usd.toFixed(2)} today. ${then}`;
    } else {
      const who = check.scope === 'agent' ? `${agent.name || 'This agent'}'s` : "The company's";
      message = `${who} spend today reached the cap of $${check.cap_usd.toFixed(2)}. ${then}`;
    }
    return openNeedsYou(client, {
      companyId: company.id, kind: 'spend_cap', agentId: agent.id,
      title: 'Daily spend cap reached',
      body: { ...details, message },
    });
  });
}

/**
 * Owner raised the cap: one step for today, and every blocked task goes back in line.
 * scope 'total' (the item was opened by the total cap) raises the total of all companies.
 */
export async function raiseCap(client, { companyId, memberId, scope = null }) {
  const amount = Number(config.spend?.raise_step_usd) || 0;
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'spend.cap_raised', details: scope === 'total' ? { scope: 'total', amount_usd: amount } : { amount_usd: amount },
  }, client);
  const { rows } = await client.query(
    `update task set state = 'queued', block_reason = null where company_id = $1 and state = 'blocked' returning id`, [companyId]);
  return { amount_usd: amount, requeued: rows.length };
}
