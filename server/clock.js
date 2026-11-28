// The one clock. Everything that asks "what day is it" or "how long ago" reads now() from here,
// so tests and the reviewer can run a week in minutes with a fake clock.
//
// The fake clock is an offset added to real time. It only moves when NIGHTSHIFT_DEV_CLOCK=1
// (or in tests via setOffset). It is saved to .devclock.json so a restart keeps the same day.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './env.js';

const FILE = path.join(ROOT, '.devclock.json');
let offsetMs = 0;

export const devClockEnabled = () => process.env.NIGHTSHIFT_DEV_CLOCK === '1';

if (devClockEnabled()) {
  try {
    const saved = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (Number.isFinite(saved.offset_ms)) offsetMs = saved.offset_ms;
  } catch { /* no saved offset */ }
}

export function now() {
  return new Date(Date.now() + offsetMs);
}

export function offset() {
  return offsetMs;
}

/** Tests and the dev endpoint only. Never moves backwards past real time. */
export function setOffset(ms) {
  offsetMs = Math.max(0, Math.round(Number(ms) || 0));
  if (devClockEnabled()) {
    try { fs.writeFileSync(FILE, JSON.stringify({ offset_ms: offsetMs }) + '\n'); } catch { /* best effort */ }
  }
  return offsetMs;
}

export function advance(ms) {
  return setOffset(offsetMs + Number(ms || 0));
}

/** 'YYYY-MM-DD' for `date` in `timeZone` (falls back to UTC for an unknown zone). */
export function dayKey(timeZone, date = now()) {
  let zone = timeZone || 'UTC';
  try { new Intl.DateTimeFormat('en-CA', { timeZone: zone }); } catch { zone = 'UTC'; }
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** Whole local days from dayKey a to dayKey b (b - a). */
export function daysBetween(a, b) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86_400_000);
}
