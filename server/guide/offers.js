// Offers: what Chief puts in front of the owner. The trigger says a rule holds; this file turns
// that into a concrete subject (which agent, which task type, which access), checks the blocks
// that need the tables, fills Chief's line, and writes the offer.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../env.js';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { postMessage } from '../flow/company.js';
import { eventAgent, fillSay, rungName } from './triggers.js';
import { googleAvailable } from '../flow/google.js';

const frameworks = new Map();

/** The company's framework (thresholds and Chief's wording). Read once per process. */
export function loadFramework(name) {
  const id = String(name || config.guide?.framework || 'founder');
  // Framework ids are file names; refuse anything that could walk out of the folder.
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new Error('Bad framework name.');
  if (!frameworks.has(id)) {
    const file = path.join(ROOT, 'config', 'frameworks', `${id}.json`);
    frameworks.set(id, JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  return frameworks.get(id);
}

export const frameworkFor = (company) => loadFramework(company?.framework || config.guide?.framework);

/**
 * Whether a module can be offered or opened in this company at all. Gmail and Drive needs the
 * one-time Google setup on this computer, and never comes to the High Signal sample. Everything
 * else always can. A module that cannot is never offered, never opened on request and never
 * shown as the next locked piece.
 */
export function moduleAvailable(company, module) {
  if (module === 'google') return googleAvailable(company);
  return true;
}

export const RUNGS = () => config.trust?.rungs || ['shadow', 'copilot', 'solo', 'silent'];

async function taskTypeByKey(client, companyId, key) {
  if (!key) return null;
  const { rows } = await client.query(
    'select * from task_type where company_id = $1 and key = $2', [companyId, key]);
  return rows[0] || null;
}

async function agentName(client, companyId, agentId) {
  if (!agentId) return null;
  const { rows } = await client.query(
    'select name from agent where company_id = $1 and id = $2', [companyId, agentId]);
  return rows[0]?.name || null;
}

const typeLabel = (tt, key) => (tt?.label || String(key || '').replace(/_/g, ' ')).toLowerCase();

/** Tasks moved off the owner so far: each finished task counted once. */
export async function tasksMovedOff(client, companyId, until, since = new Date(0)) {
  const { rows } = await client.query(
    `select count(distinct subject_id)::int as n from event
      where company_id = $1 and kind = 'task.finished' and actor_type = 'agent' and ts <= $2 and ts > $3`,
    [companyId, until, since]);
  return rows[0].n;
}

/**
 * Turns a matched trigger into the offer's subject. -> { subject, subject_key, vars } or null
 * when a table-level block applies (specialist exists, top rung, access no longer blocked).
 */
export async function resolveSubject(client, { company, entry, match, now }) {
  const cid = company.id;
  const module = entry.module;
  const base = { count: match.count, streak: match.streak, days: config.keyring?.default_days };

  if (module === 'roster') {
    const type = match.parts.type;
    // The Drafter is the generalist; a specialist for "general" would be a second Drafter.
    if (!type || type === 'general') return null;
    const tt = await taskTypeByKey(client, cid, type);
    if (!tt || tt.specialist_agent_id) return null;
    const agent_id = eventAgent(match.latest);
    return {
      subject: { type, task_type_id: tt.id, agent_id, count: match.count },
      subject_key: `roster:${type}`,
      vars: { ...base, type: typeLabel(tt, type), agent: await agentName(client, cid, agent_id) },
    };
  }

  if (module === 'trust_ladder') {
    const { agent_id, type } = match.parts;
    const tt = await taskTypeByKey(client, cid, type);
    if (!tt) return null;
    const { rows: [trust] } = await client.query(
      'select rung from trust where company_id = $1 and agent_id = $2 and task_type_id = $3',
      [cid, agent_id, tt.id]);
    if (!trust) return null;
    const rungs = RUNGS();
    const i = rungs.indexOf(trust.rung);
    // Never past the top rung (silent): there is nothing left to promote to.
    if (i < 0 || i >= rungs.length - 1) return null;
    const to = rungs[i + 1];
    // An accepted subject never comes back, so after a move down (a miss, or the owner in the
    // agent's settings) the same rung needs a new key, or the rung could never be earned again.
    // The key gains the number of moves down so far; with none it stays as it always was.
    const { rows: [{ n: downs }] } = await client.query(
      `select count(*)::int as n from event
        where company_id = $1 and kind = 'trust.demoted' and subject_id::text = $2 and details->>'type' = $3`,
      [cid, agent_id, type]);
    return {
      subject: { agent_id, task_type_id: tt.id, type, from: trust.rung, to },
      // The current rung is part of the key, so each promotion is its own offer.
      subject_key: `trust_ladder:${agent_id}:${type}:${trust.rung}${downs ? `:${downs}` : ''}`,
      vars: { ...base, type: typeLabel(tt, type), agent: await agentName(client, cid, agent_id), next_rung: rungName(to) },
    };
  }

  if (module === 'keyring') {
    const { agent_id, action } = match.parts;
    // Only while the work is still waiting: once access arrives (or the action is dropped) the
    // offer would ask for something nobody needs.
    const { rows: blocked } = await client.query(
      `select 1 from pending_action
        where company_id = $1 and agent_id = $2 and action = $3 and state = 'blocked' limit 1`,
      [cid, agent_id, action]);
    if (!blocked.length) return null;
    const det = match.latest.details || {};
    const { rows: [{ n: grants }] } = await client.query(
      `select count(*)::int as n from access_grant where company_id = $1 and agent_id = $2 and action = $3`,
      [cid, agent_id, action]);
    const tt = await taskTypeByKey(client, cid, det.type);
    const days = Number.isInteger(det.days) && det.days > 0 ? det.days : config.keyring?.default_days;
    const name = (await agentName(client, cid, agent_id)) || det.agent_name || null;
    return {
      subject: {
        agent_id, task_type_id: tt?.id || null, type: det.type || null,
        action, action_label: det.action_label || action, scope_label: det.scope_label || '', days,
      },
      // One subject per grant generation: after a grant expires or is revoked, the next block
      // is a new subject, so the owner can be asked again.
      subject_key: `keyring:${agent_id}:${action}:${grants}`,
      vars: { ...base, agent: name, action_label: det.action_label || action, scope_label: det.scope_label, days },
    };
  }

  const vars = { ...base };
  // Same window as the Scoreboard panel (last 7 local days), so the offer and the panel agree.
  if (module === 'scoreboard') vars.count = await tasksMovedOff(client, cid, now, new Date(now.getTime() - 7 * 86_400_000));
  return { subject: {}, subject_key: module, vars };
}

/**
 * Writes the offer, moves the module to `offered`, posts Chief's line and logs offer.made.
 * Call inside the engine's transaction.
 */
export async function makeOffer(client, { company, entry, resolved, match, chiefId, now, today }) {
  const say = fillSay(entry.say, resolved.vars);
  const trigger = {
    when: entry.when, count: match.count, streak: match.streak, days: match.days,
    event_id: Number(match.threshold.id),
  };
  const { rows: [offer] } = await client.query(
    `insert into offer (company_id, module, kind, subject, subject_key, say, trigger, day, status, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, 'open', $9) returning *`,
    [company.id, entry.module, entry.kind, JSON.stringify(resolved.subject), resolved.subject_key,
      say, JSON.stringify(trigger), today, now]);

  const { rows: [mod] } = await client.query(
    'select status from module_state where company_id = $1 and module = $2 for update', [company.id, entry.module]);
  // A module that is already unlocked (a repeat offer) stays unlocked. A snooze that ran out
  // counts as not yet seen, so it shows as offered again.
  if (!mod || mod.status === 'locked' || mod.status === 'snoozed') {
    await client.query(
      `insert into module_state (company_id, module, status, snoozed_until, updated_at)
       values ($1, $2, 'offered', null, $3)
       on conflict (company_id, module) do update set status = 'offered', snoozed_until = null, updated_at = $3`,
      [company.id, entry.module, now]);
    await logEvent({
      company_id: company.id, actor_type: 'system', kind: 'module.state_changed',
      details: { module: entry.module, from: mod?.status || 'locked', to: 'offered' },
    }, client);
  }

  await postMessage(client, {
    companyId: company.id, authorType: 'agent', authorId: chiefId,
    kind: 'notice', body: say, meta: { offer_id: offer.id },
  });
  await logEvent({
    company_id: company.id, actor_type: 'agent', actor_id: chiefId,
    kind: 'offer.made', subject_type: 'offer', subject_id: offer.id,
    details: { module: entry.module, kind: entry.kind, subject_key: resolved.subject_key, say },
  }, client);
  return offer;
}
