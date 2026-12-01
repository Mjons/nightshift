// The guide engine. Rules lead, the model speaks: what Chief offers next is decided here, by
// plain rules from the framework over the one event log. No model call anywhere in this file.
//
// One offer at a time, at most `limits.offers_per_day` per local day, and every "now" comes
// from clock.now() so a fake clock can walk a week in a test.
import { tx, query } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { now as clockNow, daysBetween, dayKey } from '../clock.js';
import { getCompanyById } from '../flow/company.js';
import { badRequest, conflict, notFound } from '../routes/http.js';
import { EFFECTS } from './effects.js';
import { matchTrigger, kindsFor, DEFAULT_GROUP } from './triggers.js';
import { frameworkFor, resolveSubject, makeOffer, moduleAvailable } from './offers.js';

const DAY_MS = 86_400_000;
const ANSWERS = new Set(['accepted', 'tweaked', 'snoozed']);

// EFFECTS is frozen and owned by the lead. Tests swap in fakes here (or per call through
// opts.effects) instead of mutating it.
let effectsOverride = null;
export function _setEffects(map) { effectsOverride = map || null; }
const effectsOf = (opts) => opts?.effects || effectsOverride || EFFECTS;

/** A zone Postgres and Intl both accept; anything unknown falls back to UTC. */
export function safeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC' });
    return tz || 'UTC';
  } catch {
    return 'UTC';
  }
}

export const lockGuide = (client, companyId) =>
  client.query('select pg_advisory_xact_lock(hashtext($1))', ['guide:' + companyId]);

/**
 * Withdraws open Roster offers whose kind of work already has an agent of its own. Withdrawn, like
 * a stale promotion or Keyring offer: never answered, so it is not logged as an answer.
 * -> the withdrawn offer ids.
 */
export async function withdrawStaleRosterOffers(client, companyId) {
  const { rows } = await client.query(
    `update offer o set status = 'withdrawn'
       from task_type t
      where o.company_id = $1 and o.status = 'open' and o.module = 'roster'
        and t.company_id = o.company_id and t.key = o.subject->>'type'
        and t.specialist_agent_id is not null
      returning o.id`, [companyId]);
  return rows.map((r) => r.id);
}

/** Loads the event rows the framework's rules read, up to `now`. */
async function loadEvents(client, companyId, unlocks, now, tz) {
  const kinds = new Set();
  let dayActive = false;
  for (const u of unlocks) {
    for (const k of kindsFor(u.when || {})) {
      if (k === 'day.active') dayActive = true;
      else if (k) kinds.add(k);
    }
  }
  const { rows } = await client.query(
    `select id, ts, kind, actor_type, actor_id, subject_type, subject_id, details
       from event where company_id = $1 and kind = any($2) and ts <= $3 order by id`,
    [companyId, [...kinds], now]);
  if (dayActive) {
    // One row per local day with any member event: enough for distinct_days, and it keeps a
    // long log from being read into memory.
    const { rows: days } = await client.query(
      `select min(id) as id, min(ts) as ts, 'day.active' as kind, 'member' as actor_type,
              null::uuid as actor_id, null as subject_type, null::uuid as subject_id, '{}'::jsonb as details
         from event where company_id = $1 and actor_type = 'member' and ts <= $2
        group by (ts at time zone $3)::date`,
      [companyId, now, tz]);
    rows.push(...days);
  }
  return rows;
}

/**
 * Makes at most one offer for the company. -> the new offer row, or null.
 * opts: { framework, effects } for tests.
 */
export async function evaluate(company, opts = {}) {
  if (!company?.id) return null;
  const fw = opts.framework || frameworkFor(company);
  const unlocks = fw.unlocks || [];
  const perDay = Number(fw.limits?.offers_per_day ?? 1);
  const tz = safeZone(company.timezone);

  return tx(async (client) => {
    // The ticker and the event debounce can both call this; the lock makes them take turns so
    // two offers can never be made at once.
    await lockGuide(client, company.id);
    const now = clockNow();
    const today = dayKey(tz, now);

    // A promotion offer goes stale when the rung moved since it was made (a demotion, or a
    // promotion some other way). Withdraw it so it cannot block every later offer.
    await client.query(
      `update offer o set status = 'withdrawn'
         from trust t
        where o.company_id = $1 and o.status = 'open' and o.module = 'trust_ladder'
          and t.agent_id = (o.subject->>'agent_id')::uuid
          and t.task_type_id = (o.subject->>'task_type_id')::uuid
          and t.rung <> o.subject->>'from'`, [company.id]);
    // A Keyring offer goes stale once nothing is blocked on that access any more.
    await client.query(
      `update offer o set status = 'withdrawn'
        where o.company_id = $1 and o.status = 'open' and o.module = 'keyring'
          and not exists (select 1 from pending_action p
                           where p.company_id = o.company_id and p.state = 'blocked'
                             and p.agent_id = (o.subject->>'agent_id')::uuid
                             and p.action = o.subject->>'action')`, [company.id]);

    // A Roster offer goes stale once its kind of work has an agent of its own (Phase 1.9: the owner
    // can make one in the Roster without the offer). Accepting it would only fail, and an open
    // offer blocks every later one.
    await withdrawStaleRosterOffers(client, company.id);

    const { rows: open } = await client.query(
      `select 1 from offer where company_id = $1 and status = 'open' limit 1`, [company.id]);
    if (open.length) return null;

    // Day 1 is the Phase 0 sitting: it already unlocked briefs and Needs You, so Chief waits.
    const firstDay = Number(fw.limits?.first_offer_day ?? 1);
    if (firstDay > 1) {
      const { rows: [start] } = await client.query(
        `select coalesce(
           (select min(ts) from event where company_id = $1 and kind = 'owner.created'),
           (select min(created_at) from member where company_id = $1 and role = 'owner')) as ts`,
        [company.id]);
      const dayNo = start?.ts ? daysBetween(dayKey(tz, new Date(start.ts)), today) + 1 : 1;
      if (dayNo < firstDay) return null;
    }

    const { rows: [made] } = await client.query(
      `select count(*)::int as n from event
        where company_id = $1 and kind = 'offer.made' and (ts at time zone $2)::date = $3::date`,
      [company.id, tz, today]);
    if (made.n >= perDay) return null;

    // Chief speaks the offer in the thread; with no named Chief or no thread there is no one to say it.
    const { rows: [chief] } = await client.query(
      `select id from agent where company_id = $1 and kind = 'chief' and name is not null`, [company.id]);
    const { rows: [thread] } = await client.query(
      'select id from thread where company_id = $1 limit 1', [company.id]);
    if (!chief || !thread) return null;

    const { rows: modRows } = await client.query(
      'select module, status, snoozed_until from module_state where company_id = $1', [company.id]);
    const modules = Object.fromEntries(modRows.map((m) => [m.module, m]));

    const { rows: answered } = await client.query(
      `select module, subject_key, answer, snoozed_until from offer
        where company_id = $1 and status = 'answered'`, [company.id]);
    const subjectBlocked = (module, key) => answered.some((o) => o.module === module && o.subject_key === key && (
      // An accepted subject never comes back; a snoozed one waits out its snooze.
      o.answer === 'accepted' || o.answer === 'tweaked'
      || (o.answer === 'snoozed' && o.snoozed_until && new Date(o.snoozed_until) > now)));

    const events = await loadEvents(client, company.id, unlocks, now, tz);

    for (const entry of unlocks) {
      if (!moduleAvailable(company, entry.module)) continue;
      const mod = modules[entry.module];
      const status = mod?.status || 'locked';
      if (status === 'unlocked' && !entry.repeat) continue;
      if (status === 'snoozed' && mod.snoozed_until && new Date(mod.snoozed_until) > now) continue;

      const group = entry.when?.same || DEFAULT_GROUP[entry.module] || null;
      const matches = matchTrigger(entry.when || {}, events, { today, timeZone: tz, group });
      for (const match of matches) {
        const resolved = await resolveSubject(client, { company, entry, match, now });
        if (!resolved || subjectBlocked(entry.module, resolved.subject_key)) continue;
        return makeOffer(client, { company, entry, resolved, match, chiefId: chief.id, now, today });
      }
    }
    return null;
  });
}

/** The open offer, or null. */
export async function currentOffer(companyId) {
  const { rows } = await query(
    `select * from offer where company_id = $1 and status = 'open' order by created_at desc limit 1`, [companyId]);
  return rows[0] || null;
}

// Control characters other than tab and newlines have no business in typed text.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

/**
 * Checks a tweak against the module's tweak_fields. -> a clean object, or null when there is
 * nothing to check. Throws a 400 with plain words for anything off.
 */
export function validateTweak(effect, tweak) {
  if (tweak === undefined || tweak === null) return null;
  if (typeof tweak !== 'object' || Array.isArray(tweak)) throw badRequest('tweak must be an object.');
  const fields = effect?.tweak_fields || [];
  const byKey = Object.fromEntries(fields.map((f) => [f.key, f]));
  for (const k of Object.keys(tweak)) {
    if (!byKey[k]) throw badRequest(`${k} cannot be changed on this offer.`);
  }
  const out = {};
  for (const f of fields) {
    const raw = tweak[f.key];
    if (raw === undefined || raw === null || raw === '') {
      if (f.required) throw badRequest(`${f.label || f.key} is required.`);
      continue;
    }
    if (f.type === 'int') {
      const n = typeof raw === 'string' && /^\s*-?\d+\s*$/.test(raw) ? Number(raw) : raw;
      if (!Number.isInteger(n)) throw badRequest(`${f.label || f.key} must be a whole number.`);
      if ((f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max)) {
        throw badRequest(`${f.label || f.key} must be from ${f.min ?? n} to ${f.max ?? n}.`);
      }
      out[f.key] = n;
    } else {
      if (typeof raw !== 'string') throw badRequest(`${f.label || f.key} must be text.`);
      const v = raw.trim();
      const max = f.max ?? 200;
      if (v.length < 1) throw badRequest(`${f.label || f.key} cannot be empty.`);
      if (v.length > max) throw badRequest(`${f.label || f.key} can be at most ${max} characters.`);
      if (CONTROL.test(v) || /[\r\n]/.test(v)) throw badRequest(`${f.label || f.key} has characters that are not allowed.`);
      out[f.key] = v;
    }
  }
  return out;
}

async function setUnlocked(client, { companyId, module, now }) {
  const { rows: [mod] } = await client.query(
    'select status from module_state where company_id = $1 and module = $2 for update', [companyId, module]);
  const from = mod?.status || 'locked';
  if (from === 'unlocked') return null;
  await client.query(
    `insert into module_state (company_id, module, status, unlocked_at, snoozed_until, updated_at)
     values ($1, $2, 'unlocked', $3, null, $3)
     on conflict (company_id, module) do update set status = 'unlocked', unlocked_at = $3, snoozed_until = null, updated_at = $3`,
    [companyId, module, now]);
  await logEvent({
    company_id: companyId, actor_type: 'system', kind: 'module.state_changed',
    details: { module, from, to: 'unlocked' },
  }, client);
  return from;
}

/**
 * The owner's answer to an offer. -> { ok: true }
 * 404 unknown offer, 409 not open, 400 bad answer or tweak.
 */
export async function answerOffer({ companyId, memberId, offerId, answer, tweak }, opts = {}) {
  if (!ANSWERS.has(answer)) throw badRequest('answer must be accepted, tweaked or snoozed.');
  const company = await getCompanyById(companyId);
  if (!company) throw notFound();
  const effects = effectsOf(opts);
  const fw = opts.framework || frameworkFor(company);
  const snoozeDays = Number(fw.limits?.snooze_days ?? 3);

  await tx(async (client) => {
    await lockGuide(client, companyId);
    const now = clockNow();
    const { rows: [offer] } = await client.query(
      'select * from offer where id = $1 and company_id = $2 for update', [offerId, companyId]);
    if (!offer) throw notFound('No such offer.');
    if (offer.status !== 'open') throw conflict('not_open', 'That offer was already answered.');
    const effect = effects[offer.module] || { accept: null, tweak_fields: [] };

    let clean = null;
    if (answer === 'snoozed') {
      const until = new Date(now.getTime() + snoozeDays * DAY_MS);
      await client.query(
        `update offer set status = 'answered', answer = 'snoozed', snoozed_until = $2,
                answered_at = $3, answered_by = $4 where id = $1`,
        [offer.id, until, now, memberId]);
      const { rows: [mod] } = await client.query(
        'select status from module_state where company_id = $1 and module = $2 for update', [companyId, offer.module]);
      // Only a module that was waiting on this offer is snoozed. A repeat offer on an unlocked
      // module leaves the module open.
      if (mod?.status === 'offered') {
        await client.query(
          `update module_state set status = 'snoozed', snoozed_until = $3, updated_at = $4
            where company_id = $1 and module = $2`,
          [companyId, offer.module, until, now]);
        await logEvent({
          company_id: companyId, actor_type: 'system', kind: 'module.state_changed',
          details: { module: offer.module, from: 'offered', to: 'snoozed' },
        }, client);
      }
    } else {
      if (effect.requires_tweak && answer !== 'tweaked') {
        const f = (effect.tweak_fields || []).find((x) => x.required);
        throw badRequest(`${f?.label || 'This offer needs a detail'} first.`);
      }
      clean = validateTweak(effect, tweak);
      if (answer === 'tweaked' && (!clean || !Object.keys(clean).length)) {
        throw badRequest('A tweak needs at least one field.');
      }
      if (typeof effect.accept === 'function') {
        await effect.accept(client, { company, offer, tweak: clean, memberId });
      }
      await setUnlocked(client, { companyId, module: offer.module, now });
      await client.query(
        `update offer set status = 'answered', answer = $2, tweak = $3, answered_at = $4, answered_by = $5
          where id = $1`,
        [offer.id, answer, clean ? JSON.stringify(clean) : null, now, memberId]);
    }

    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'offer.answered', subject_type: 'offer', subject_id: offer.id,
      details: { module: offer.module, kind: offer.kind, answer, tweak: clean },
    }, client);
  });

  // The daily limit usually stops a second offer today; when it does not, the next one is ready.
  try {
    await evaluate(company, opts);
  } catch (err) {
    console.error('[guide] evaluate after answer failed:', err?.code || 'error');
  }
  return { ok: true };
}

/**
 * Principle 7: asking unlocks early. Call inside the caller's transaction.
 * -> true when something changed.
 */
export async function unlockOnRequest(client, { company, module, memberId }, opts = {}) {
  const fw = opts.framework || frameworkFor(company);
  if (!(fw.unlocks || []).some((u) => u.module === module)) return false;
  // Gmail and Drive without the Google setup (or in the High Signal sample) stays shut: chat says why.
  if (!moduleAvailable(company, module)) return false;
  await lockGuide(client, company.id);
  const now = clockNow();
  const { rows: [mod] } = await client.query(
    'select status from module_state where company_id = $1 and module = $2 for update', [company.id, module]);
  if (mod?.status === 'unlocked') return false;

  await client.query(
    `update offer set status = 'withdrawn' where company_id = $1 and module = $2 and status = 'open'`,
    [company.id, module]);
  await logEvent({
    company_id: company.id, actor_type: 'member', actor_id: memberId,
    kind: 'module.requested', details: { module, via: 'chat' },
  }, client);
  await setUnlocked(client, { companyId: company.id, module, now });
  // Only the Load Map has something to do with no subject (build the map). Roster, Trust Ladder
  // and Keyring just open their panel: there is no agent or access to act on yet.
  if (module === 'load_map') {
    const effect = effectsOf(opts).load_map;
    if (typeof effect?.accept === 'function') {
      await effect.accept(client, { company, offer: null, tweak: null, memberId });
    }
  }
  return true;
}
