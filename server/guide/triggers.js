// Pure trigger evaluation: framework `when` rules over event rows. No database, no clock reads.
// The engine loads the rows and passes "today"; this file only answers "does the rule hold,
// and for which subjects". Keeping it pure is what makes "rules lead" testable line by line.
import { dayKey } from '../clock.js';

// Events that end a streak for one agent and task type. A promotion resets the count on
// purpose: the next rung has to be earned again from zero.
export const STREAK_BREAKERS = ['result.approved_edited', 'result.sent_back', 'trust.promoted', 'trust.demoted'];

// Modules whose subject is finer than the framework's `same` says. The Keyring offer is per
// agent and action (subject key keyring:<agent_id>:<action>), so its events group that way.
export const DEFAULT_GROUP = { keyring: 'agent+action' };

const d = (e) => e.details || {};

/** The agent an event is about: details.agent_id, or the subject when the subject is an agent. */
export function eventAgent(e) {
  return d(e).agent_id || (e.subject_type === 'agent' ? e.subject_id : null) || null;
}

/** -> group key string and its parts, or null when the event lacks what the grouping needs. */
export function groupOf(e, by) {
  if (!by) return { key: '', parts: {} };
  if (by === 'type') {
    const type = d(e).type;
    return type ? { key: type, parts: { type } } : null;
  }
  if (by === 'agent+type') {
    const agent_id = eventAgent(e);
    const type = d(e).type;
    return agent_id && type ? { key: `${agent_id}:${type}`, parts: { agent_id, type } } : null;
  }
  if (by === 'agent+action') {
    const agent_id = eventAgent(e);
    const action = d(e).action;
    return agent_id && action ? { key: `${agent_id}:${action}`, parts: { agent_id, action } } : null;
  }
  throw new Error(`Unknown grouping "${by}"`);
}

/**
 * The event kinds a rule counts. `event` is one kind, or a list of kinds that all count toward
 * the same total (the Drafts rule counts approvals as is and approvals with edits together).
 */
export function eventKinds(when) {
  const e = when?.event;
  if (Array.isArray(e)) return e.filter((k) => typeof k === 'string' && k);
  return typeof e === 'string' && e ? [e] : [];
}

/** Event kinds the engine must load to judge this rule. */
export function kindsFor(when) {
  const kinds = eventKinds(when);
  if (when.streak) kinds.push(...STREAK_BREAKERS);
  return kinds;
}

const localDay = (e, timeZone) => dayKey(timeZone, e.ts instanceof Date ? e.ts : new Date(e.ts));

/**
 * Judge one `when` rule.
 *
 * @param {object} when    from the framework: { event, count?, same?, streak?, next_day?, distinct_days? }.
 *                         `event` is one kind or a list of kinds (any of them counts).
 * @param {object[]} events rows { id, ts, kind, actor_type, actor_id, subject_type, subject_id, details },
 *                         any order. Rows of other kinds are ignored. For `day.active` pass one row per
 *                         member event (or one per day; only distinct local days are counted).
 * @param {object} opts    { today: 'YYYY-MM-DD', timeZone, group?: override of when.same }
 * @returns {object[]} one entry per subject whose rule holds, earliest earned first:
 *   { key, parts, count, streak, days, threshold, latest, events }
 *   `threshold` is the event that made the rule hold, `latest` the newest matching event.
 */
export function matchTrigger(when, events, { today, timeZone = 'UTC', group } = {}) {
  const kinds = new Set(eventKinds(when));
  if (!kinds.size) return [];
  const dayActive = kinds.has('day.active');
  const by = group !== undefined ? group : (when.same || null);
  const sorted = [...events].sort((a, b) => Number(a.id) - Number(b.id));
  const breakers = new Set(when.streak ? STREAK_BREAKERS : []);
  const matches = (e) => kinds.has(e.kind) || (dayActive && e.actor_type === 'member');

  // Walk in log order, keeping per group: every match, and the run since the last breaker.
  const groups = new Map();
  const groupFor = (g) => {
    if (!groups.has(g.key)) groups.set(g.key, { key: g.key, parts: g.parts, all: [], run: [] });
    return groups.get(g.key);
  };
  for (const e of sorted) {
    if (breakers.has(e.kind)) {
      const g = groupOf(e, by);
      if (g && groups.has(g.key)) groups.get(g.key).run = [];
      continue;
    }
    if (!matches(e)) continue;
    const g = groupOf(e, by);
    if (!g) continue;
    const entry = groupFor(g);
    entry.all.push(e);
    entry.run.push(e);
  }

  const out = [];
  for (const g of groups.values()) {
    const count = g.all.length;
    if (!count) continue;
    let threshold = g.all[g.all.length - 1];
    if (when.count !== undefined) {
      if (count < when.count) continue;
      threshold = g.all[Math.max(0, when.count - 1)];
    }
    const streak = g.run.length;
    if (when.streak !== undefined) {
      if (streak < when.streak) continue;
      threshold = g.run[when.streak - 1];
    }
    let days = 0;
    if (when.distinct_days !== undefined || dayActive) {
      const seen = [];
      for (const e of g.all) {
        const k = localDay(e, timeZone);
        if (!seen.includes(k)) {
          seen.push(k);
          // The day the count was reached is the one that earned it.
          if (seen.length === when.distinct_days) threshold = e;
        }
      }
      days = seen.length;
      if (when.distinct_days !== undefined && days < when.distinct_days) continue;
    }
    // "The next day": the rule held on an earlier local day than today, so the offer waits a night.
    if (when.next_day && !(localDay(threshold, timeZone) < today)) continue;
    out.push({
      key: g.key, parts: g.parts, count, streak, days,
      threshold, latest: g.all[g.all.length - 1], events: g.all,
    });
  }
  return out.sort((a, b) => Number(a.threshold.id) - Number(b.threshold.id));
}

const RUNG_NAMES = { shadow: 'Shadow', copilot: 'Co-pilot', solo: 'Solo', silent: 'Silent' };
export const rungName = (r) => RUNG_NAMES[r] || r;

/** Fills {placeholders} in Chief's line. Unknown or missing values are left as written. */
export function fillSay(say, vars) {
  return String(say).replace(/\{(\w+)\}/g, (whole, k) => (
    vars[k] === undefined || vars[k] === null || vars[k] === '' ? whole : String(vars[k])));
}
