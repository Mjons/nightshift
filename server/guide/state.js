// The guide's slice of State: what day it is, the open offer, every module's status, the next
// locked piece, and the Scoreboard and boss once they are earned.
import { query } from '../db/pool.js';
import { now as clockNow, dayKey, daysBetween, devClockEnabled } from '../clock.js';
import { EFFECTS } from './effects.js';
import { currentOffer, safeZone } from './engine.js';
import { frameworkFor, moduleAvailable } from './offers.js';
import { computeScore } from './score.js';
import { bossShape, bossStatus, bossAvailable, latestBoss } from './boss.js';

export function offerShape(offer, entry) {
  if (!offer) return null;
  const effect = EFFECTS[offer.module] || {};
  return {
    id: offer.id,
    module: offer.module,
    kind: offer.kind,
    say: offer.say,
    cta: entry?.cta || null,
    subject: offer.subject || {},
    tweak_fields: effect.tweak_fields || [],
    requires_tweak: Boolean(effect.requires_tweak),
    created_at: offer.created_at,
  };
}

export async function guideState(company, session, base) {
  const now = clockNow();
  const tz = safeZone(company.timezone);
  const today = dayKey(tz, now);
  const fw = frameworkFor(company);

  const [offer, modRows, ownerStart, boss, bs] = await Promise.all([
    currentOffer(company.id),
    query('select module, status from module_state where company_id = $1', [company.id]),
    // The owner.created event carries the clock's time; the member row's default does not.
    query(
      `select coalesce(
         (select min(ts) from event where company_id = $1 and kind = 'owner.created'),
         (select min(created_at) from member where company_id = $1 and role = 'owner')) as ts`,
      [company.id]),
    latestBoss(company.id),
    bossStatus(company.id),
  ]);

  const modules = Object.fromEntries(modRows.rows.map((m) => [m.module, m.status]));
  const startTs = ownerStart.rows[0]?.ts;
  const day = startTs ? Math.max(1, daysBetween(dayKey(tz, new Date(startTs)), today) + 1) : 1;
  const entryFor = (m) => (fw.unlocks || []).find((u) => u.module === m);
  const nextEntry = (fw.unlocks || []).find((u) => (modules[u.module] || 'locked') === 'locked' && moduleAvailable(company, u.module));

  return {
    day,
    today,
    dev_clock: devClockEnabled(),
    now: now.toISOString(),
    offer: offer ? offerShape(offer, entryFor(offer.module)) : null,
    modules,
    next_locked: nextEntry ? { module: nextEntry.module, title: nextEntry.title, hint: nextEntry.hint } : null,
    score: modules.scoreboard === 'unlocked' ? await computeScore(company) : null,
    boss: bossShape(boss),
    boss_available: bossAvailable(bs),
  };
}
