import { api, sleep, waitFor } from './api.mjs';
const a = api(4772); const R = (k, v) => console.log(k, JSON.stringify(v));
const st = async () => (await a.get('/api/state')).body;
const clock = async (h) => { await a.post('/api/dev/clock', { hours: h }); await sleep(2500); };
const pend = async () => (await a.get('/api/inbox')).body.items.filter((i) => !i.resolution && !i.resolved_at && i.state !== 'resolved');
const settle = async () => { await waitFor(async () => { const s = await st(); return s.tasks.queued + s.tasks.running === 0; }, 60000); await sleep(800); };
await a.post('/api/login', { password: 'r2-pass-12345' });
let s = await st();
for (let i = 0; i < 4 && !(s.offer && s.offer.module === 'scoreboard'); i++) {
  if (s.offer) { await a.post(`/api/offers/${s.offer.id}/answer`, { answer: 'snoozed' }); }
  for (const it of await pend()) await a.post(`/api/inbox/${it.id}/resolve`, { action: 'approve' });
  await clock(24); await settle(); s = await st(); R('day', [s.day, s.offer?.say]);
}
R('e.offer', s.offer?.say);
await a.post(`/api/offers/${s.offer.id}/answer`, { answer: 'accepted' }); await sleep(1500);
s = await st(); R('e.panel', { this_week: s.score.this_week });
R('open items before boss', (await pend()).map((i) => i.title));
R('boss start', (await a.post('/api/boss/start')).status);
await clock(4); s = await st(); R('f.boss', s.boss);
