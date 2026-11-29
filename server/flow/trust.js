// The Trust Ladder: shadow -> copilot -> solo -> silent, per agent and task type.
// Up one rung only when the owner accepts a promotion offer. Down one rung on any miss (an edited
// or sent-back result). Each change resets the streak and the Solo sample counter, and is logged.
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { postMessage } from './company.js';
import { now } from '../clock.js';
import { HttpError, conflict } from '../routes/http.js';
import { RUNGS } from './actions.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LESSONS_KEPT = 10;
const LESSON_MAX = 500;

export const nextRung = (r) => RUNGS[RUNGS.indexOf(r) + 1] || null;
export const prevRung = (r) => (RUNGS.indexOf(r) > 0 ? RUNGS[RUNGS.indexOf(r) - 1] : 'shadow');

/** Solo samples one result in this many for review. */
export function sampleEvery() {
  const n = Math.floor(Number(config.trust?.solo_sample_every));
  return Number.isFinite(n) && n >= 1 ? n : 5;
}

async function lockTrust(client, companyId, agentId, taskTypeId) {
  const { rows } = await client.query(
    `select tr.*, tt.key as type_key, tt.label as type_label from trust tr join task_type tt on tt.id = tr.task_type_id
      where tr.company_id = $1 and tr.agent_id = $2 and tr.task_type_id = $3 for update of tr`,
    [companyId, agentId, taskTypeId]);
  return rows[0] || null;
}

/**
 * Accept effect for a trust_ladder offer. offer.subject = { agent_id, task_type_id, type, from, to }.
 * Refuses (409) when the rung moved since the offer was made, so a stale offer never promotes an
 * agent that has since been demoted.
 */
export async function promote(client, { company, offer, tweak, memberId }) {
  const s = offer?.subject || {};
  if (!UUID.test(String(s.agent_id || ''))) throw new HttpError(400, 'bad_offer', 'This offer does not name an agent.');
  let taskTypeId = UUID.test(String(s.task_type_id || '')) ? s.task_type_id : null;
  if (!taskTypeId && typeof s.type === 'string') {
    const { rows } = await client.query('select id from task_type where company_id = $1 and key = $2', [company.id, s.type]);
    taskTypeId = rows[0]?.id || null;
  }
  if (!taskTypeId) throw new HttpError(400, 'bad_offer', 'This offer does not name a task type.');

  const row = await lockTrust(client, company.id, s.agent_id, taskTypeId);
  if (!row) throw conflict('stale_offer', 'That agent has no trust record for this work. Nothing was changed.');
  const to = nextRung(row.rung);
  if (!to) throw conflict('stale_offer', 'That agent is already at the top rung. Nothing was changed.');
  if ((s.from && s.from !== row.rung) || (s.to && s.to !== to)) {
    throw conflict('stale_offer', 'That agent\'s rung changed since this offer was made. Nothing was changed.');
  }

  const at = now();
  await client.query(
    `update trust set rung = $2, streak = 0, since_sample = 0, promoted_at = $3, updated_at = $3 where id = $1`,
    [row.id, to, at]);
  await logEvent({
    company_id: company.id, actor_type: 'member', actor_id: memberId || null, kind: 'trust.promoted',
    subject_type: 'agent', subject_id: s.agent_id, details: { type: row.type_key, from: row.rung, to },
  }, client);
  return { from: row.rung, to };
}

/**
 * One miss: down one rung (not below shadow), streak and sample counter to 0. trust.demoted is
 * logged only when the rung actually moved. -> { from, to } or null when there is no trust row.
 */
export async function demote(client, { companyId, agentId, taskTypeId, reason, memberId = null }) {
  const row = await lockTrust(client, companyId, agentId, taskTypeId);
  if (!row) return null;
  const to = prevRung(row.rung);
  await client.query(
    `update trust set rung = $2, streak = 0, since_sample = 0, updated_at = $3 where id = $1`, [row.id, to, now()]);
  if (to !== row.rung) {
    // reason 'owner': the owner moved it down in the agent's settings, so the owner is the actor.
    const byOwner = reason === 'owner';
    await logEvent({
      company_id: companyId, actor_type: byOwner ? 'member' : 'system', actor_id: byOwner ? memberId : null,
      kind: 'trust.demoted', subject_type: 'agent', subject_id: agentId,
      details: { type: row.type_key, from: row.rung, to, reason },
    }, client);
    // Say why in the thread: a rung that just drops with no word reads like a bug.
    const { rows: [names] } = await client.query(
      `select a.name as agent, c.id as chief_id, c.name as chief
         from agent a join agent c on c.company_id = a.company_id and c.kind = 'chief'
        where a.id = $1`, [agentId]);
    if (names?.chief_id) {
      const why = byOwner ? 'you moved it down' : reason === 'sent_back' ? 'you sent one back' : 'you edited one';
      const label = { shadow: 'Shadow', copilot: 'Co-pilot', solo: 'Solo', silent: 'Silent' };
      await postMessage(client, {
        companyId, authorType: 'agent', authorId: names.chief_id, kind: 'notice',
        body: `${names.agent} is back to ${label[to]} on ${String(row.type_label || row.type_key).toLowerCase()} because ${why}. Five clean ones in a row earn it back.`,
      });
    }
  }
  return { from: row.rung, to };
}

/** An untouched approval: streak + 1. */
export async function bumpStreak(client, { companyId, agentId, taskTypeId }) {
  await client.query(
    `update trust set streak = streak + 1, updated_at = $4 where company_id = $1 and agent_id = $2 and task_type_id = $3`,
    [companyId, agentId, taskTypeId, now()]);
}

/**
 * The owner moves a worker down one rung for one kind of work, from its settings. It only takes
 * power away: there is no owner move up (promotion is earned through the Trust Ladder offer).
 * -> { from, to }. 409 when it is already at the bottom rung.
 */
export async function demoteByOwner(client, { companyId, agentId, taskTypeId, memberId }) {
  const row = await lockTrust(client, companyId, agentId, taskTypeId);
  if (!row) throw new HttpError(404, 'not_found', 'This agent does not do that kind of work.');
  if (RUNGS.indexOf(row.rung) <= 0) throw conflict('bottom_rung', 'It is already on the bottom rung, Shadow.');
  return demote(client, { companyId, agentId, taskTypeId, reason: 'owner', memberId });
}

/** Pushes one lesson onto the agent's list, keeping the last ten. */
export async function addLesson(client, agentId, lesson) {
  const text = typeof lesson === 'string' ? lesson.trim().replace(/\s+/g, ' ').slice(0, LESSON_MAX) : '';
  if (!text) return;
  const { rows: [a] } = await client.query('select lessons from agent where id = $1 for update', [agentId]);
  if (!a) return;
  const list = Array.isArray(a.lessons) ? a.lessons.filter((x) => typeof x === 'string') : [];
  list.push(text);
  await client.query('update agent set lessons = $2 where id = $1', [agentId, JSON.stringify(list.slice(-LESSONS_KEPT))]);
}

// jsonb hands objects back with its own key order, so compare with keys sorted.
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/** One line saying what the owner changed in an edited result, for the agent's lessons. */
export function editSummary(before, after, typeLabel) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  const changed = [...keys].sort().filter((k) => stable(before?.[k]) !== stable(after?.[k]));
  const what = typeLabel ? ` on ${typeLabel.toLowerCase()}` : '';
  if (!changed.length) return `The owner approved your draft${what} with edits.`;
  return `The owner edited your draft${what}: changed ${changed.join(', ')}.`;
}

/**
 * Solo: should this result be sampled for review? Counts results since the last sample and resets
 * on a sample. Call inside the transaction that stores the result. -> true to sample
 */
export async function takeSoloSample(client, { companyId, agentId, taskTypeId }) {
  const row = await lockTrust(client, companyId, agentId, taskTypeId);
  if (!row) return true; // no record to count against: review it
  const sample = row.since_sample >= sampleEvery() - 1;
  await client.query(`update trust set since_sample = $2 where id = $1`, [row.id, sample ? 0 : row.since_sample + 1]);
  return sample;
}
