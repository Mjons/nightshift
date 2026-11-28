// The Scoreboard: how many tasks moved off the owner, read straight from the log.
// A task counts once per window however many times it finished (a send-back and redo is still
// one thing off your plate).
import { query } from '../db/pool.js';
import { now as clockNow, dayKey } from '../clock.js';

const DAY_MS = 86_400_000;

/** The day key n days before `key` (pure date math on the key, so DST cannot shift it). */
export function shiftDay(key, n) {
  const t = Date.parse(key + 'T00:00:00Z') + n * DAY_MS;
  return new Date(t).toISOString().slice(0, 10);
}

/**
 * Pure: rows { subject_id, actor_id, ts } of task.finished -> Score.
 * names: agent id -> name.
 */
export function scoreFromRows(rows, { today, timeZone, names = {} }) {
  const thisWeek = Array.from({ length: 7 }, (_, i) => shiftDay(today, i - 6));
  const lastWeek = Array.from({ length: 7 }, (_, i) => shiftDay(today, i - 13));
  const inThis = new Set(thisWeek);
  const inLast = new Set(lastWeek);
  const thisTasks = new Map(); // task -> agent of its latest finish this week
  const lastTasks = new Set();
  const perDay = new Map(thisWeek.map((d) => [d, new Set()]));
  const sorted = [...rows].sort((a, b) => new Date(a.ts) - new Date(b.ts));
  for (const r of sorted) {
    if (!r.subject_id) continue;
    const day = dayKey(timeZone, new Date(r.ts));
    if (inThis.has(day)) {
      thisTasks.set(r.subject_id, r.actor_id);
      perDay.get(day).add(r.subject_id);
    } else if (inLast.has(day)) {
      lastTasks.add(r.subject_id);
    }
  }
  const agents = new Map();
  for (const agentId of thisTasks.values()) agents.set(agentId, (agents.get(agentId) || 0) + 1);
  return {
    this_week: thisTasks.size,
    last_week: lastTasks.size,
    by_day: thisWeek.map((day) => ({ day, n: perDay.get(day).size })),
    by_agent: [...agents.entries()]
      .map(([agent_id, n]) => ({ agent_id, name: names[agent_id] || null, n }))
      .sort((a, b) => b.n - a.n || String(a.name).localeCompare(String(b.name))),
  };
}

export async function computeScore(company) {
  const now = clockNow();
  const tz = company.timezone || 'UTC';
  let zone = tz;
  try { dayKey(zone, now); } catch { zone = 'UTC'; }
  const today = dayKey(zone, now);
  // Two weeks plus a day of margin; the exact local-day cut is made in scoreFromRows.
  const since = new Date(now.getTime() - 15 * DAY_MS);
  const { rows } = await query(
    `select subject_id, actor_id, ts from event
      where company_id = $1 and kind = 'task.finished' and actor_type = 'agent' and ts >= $2 and ts <= $3`,
    [company.id, since, now]);
  const { rows: agents } = await query('select id, name from agent where company_id = $1', [company.id]);
  const names = Object.fromEntries(agents.map((a) => [a.id, a.name]));
  return scoreFromRows(rows, { today, timeZone: zone, names });
}
