import { useEffect, useState } from 'react';

// The server's clock can run ahead of this machine (the dev clock moves it on purpose), so
// anything counted against server timestamps (grants, the offline afternoon) uses serverNow().
let skewMs = 0;

export function setServerNow(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  skewMs = Number.isNaN(t) ? 0 : t - Date.now();
}

export function serverNow() {
  return Date.now() + skewMs;
}

// Re-render every `ms` while `on` is true.
export function useTick(ms, on = true) {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!on) return undefined;
    const t = setInterval(() => setN((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms, on]);
}

// "2 h 14 min", "3 days", "under a minute". Plain words, no seconds.
export function durationLabel(ms) {
  if (!(ms > 0)) return '0 min';
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'under a minute';
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h < 48) return m ? `${h} h ${m} min` : `${h} h`;
  // Round, so a fresh 7-day grant reads "7 days", not "6 days".
  const d = Math.round(h / 24);
  return `${d} days`;
}

export function timeLeft(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return null;
  return t - serverNow();
}
