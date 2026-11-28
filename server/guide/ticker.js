// The ticker: the guide's heartbeat. Once a minute (config.guide.tick_seconds) it starts the
// local day, runs the daily jobs, and lets the engine look for the next offer. Between ticks,
// any new event re-runs the engine for its company after a short pause, so an offer can follow
// the action that earned it without waiting a minute.
import { query, tx } from '../db/pool.js';
import { config } from '../config.js';
import { bus, logEvent } from '../events/log.js';
import { now as clockNow, dayKey } from '../clock.js';
import { askDailyQuestion } from '../flow/daily.js';
import { pollStanding } from '../flow/standing.js';
import { expireGrants } from '../flow/keyring.js';
import { evaluate, safeZone } from './engine.js';
import { feedSample } from './feeder.js';
import { endDueBosses } from './boss.js';

const DEBOUNCE_MS = 300;

const DEFAULT_HOOKS = { askDailyQuestion, pollStanding, expireGrants, feedSample, endDueBosses, evaluate };
let hooks = { ...DEFAULT_HOOKS };

/** Tests swap the other workers' jobs (and the sample feed) for fakes. Pass null to restore. */
export function setTickerHooks(overrides) {
  hooks = { ...DEFAULT_HOOKS, ...(overrides || {}) };
}

// Error text can carry a connection string; keep only what helps and never a secret.
const scrub = (s) => String(s ?? '').replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[url]').slice(0, 300);
const logError = (step, err) => console.error(`[ticker] ${step} failed: ${scrub(err?.message || err)}`);

async function step(name, fn) {
  try {
    return await fn();
  } catch (err) {
    logError(name, err);
    return undefined;
  }
}

/**
 * Logs day.started once per company per local day. -> the day key when this call started it,
 * else null. The lock and the check share a transaction, so two callers cannot both start it.
 */
export async function startDay(company) {
  const day = dayKey(safeZone(company.timezone), clockNow());
  return tx(async (client) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', ['day:' + company.id]);
    const { rows } = await client.query(
      `select 1 from event where company_id = $1 and kind = 'day.started' and details->>'day' = $2 limit 1`,
      [company.id, day]);
    if (rows.length) return null;
    await logEvent({ company_id: company.id, actor_type: 'system', kind: 'day.started', details: { day } }, client);
    return day;
  });
}

async function pastDayOne(company, today) {
  const { rows: [r] } = await query(
    `select min(ts) as ts from event where company_id = $1 and kind = 'owner.created'`, [company.id]);
  if (!r?.ts) return false;
  return dayKey(safeZone(company.timezone), new Date(r.ts)) < today;
}

async function tickCompany(company) {
  const started = await step('day', () => startDay(company));
  if (started) {
    await step('daily question', () => hooks.askDailyQuestion(company));
    // Day 1 is the Phase 0 sitting with its six applicants; the feed starts on day 2. The feed
    // and the standing poll check the template themselves: outside High Signal they do nothing.
    if (await pastDayOne(company, started)) await step('sample feed', () => hooks.feedSample(company));
  }
  await step('standing briefs', () => hooks.pollStanding(company));
  await step('grants', () => hooks.expireGrants(company));
  await step('boss', () => hooks.endDueBosses(company));
  await step('guide', () => hooks.evaluate(company));
}

async function runTick() {
  // M.3: archived companies do nothing: no day, no feed, no polls, no grant expiry, no offers.
  const { rows } = await query('select * from company where archived_at is null order by created_at');
  for (const company of rows) await tickCompany(company);
}

// Ticks never overlap. A call during a tick waits for it and then runs one more, so a caller
// that just moved the clock (the dev route) always sees a tick that started after its change.
let current = null;
let queued = null;

export function tickNow() {
  if (!current) {
    current = runTick()
      .catch((err) => logError('tick', err))
      .finally(() => { current = null; });
    return current;
  }
  if (!queued) {
    queued = current.then(() => {
      queued = null;
      return tickNow();
    });
  }
  return queued;
}

let interval = null;
let firstTick = null;
let listener = null;
const timers = new Map();

function scheduleEvaluate(companyId) {
  clearTimeout(timers.get(companyId));
  const t = setTimeout(async () => {
    timers.delete(companyId);
    const { rows: [company] } = await query('select * from company where id = $1 and archived_at is null', [companyId])
      .catch((err) => { logError('guide', err); return { rows: [] }; });
    if (company) await step('guide', () => hooks.evaluate(company));
  }, DEBOUNCE_MS);
  t.unref?.();
  timers.set(companyId, t);
}

export function startTicker() {
  if (interval) return;
  const seconds = Number(config.guide?.tick_seconds) || 60;
  interval = setInterval(() => { tickNow(); }, seconds * 1000);
  interval.unref?.();
  // A first tick right away, so a restart on a new day starts that day without a minute's wait.
  firstTick = setTimeout(() => { firstTick = null; tickNow(); }, 0);
  firstTick.unref?.();
  listener = (row) => {
    // The engine's own events (offers) and the ticker's day marker would only loop back here.
    if (!row?.company_id || row.kind?.startsWith('offer.') || row.kind === 'day.started') return;
    scheduleEvaluate(row.company_id);
  };
  bus.on('event', listener);
}

export function stopTicker() {
  if (interval) clearInterval(interval);
  if (firstTick) clearTimeout(firstTick);
  interval = null;
  firstTick = null;
  if (listener) bus.off('event', listener);
  listener = null;
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
}

/** Resolves once no tick is running (tests and shutdown). */
export async function tickIdle() {
  while (current || queued) await (queued || current);
}
