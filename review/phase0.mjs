import { api, sleep, waitFor } from './api.mjs';
const a = api(4770);
let s = (await a.get('/api/state')).body;
if (s.stage === 'setup') { console.log('setup', (await a.post('/api/setup', { name: 'Reviewer', password: 'review-pass-1' })).status);
console.log('name', (await a.post('/api/chief/name', { name: 'Chief' })).status);
console.log('msg', (await a.post('/api/chief/message', { text: 'I spent two hours reading new member applications and checking LinkedIn for each one.' })).status); }
else console.log('login', (await a.post('/api/login', { password: 'review-pass-1' })).status);
s = await waitFor(async () => { const x = (await a.get('/api/state')).body; return x.stage === 'brief_review' ? x : null; });
console.log('stage', s.stage, Object.keys(s).join(','));
const briefId = s.brief?.id || s.brief_id;
console.log('brief', briefId);
console.log('confirm', JSON.stringify((await a.post(`/api/briefs/${briefId}/confirm`)).body));
const inbox = await waitFor(async () => { const x = (await a.get('/api/inbox')).body.items; return x.length >= 6 ? x : null; }, 90000);
console.log('inbox', inbox.length);
for (const it of inbox) console.log('approve', (await a.post(`/api/inbox/${it.id}/resolve`, { action: 'approve' })).status);
await sleep(500);
s = (await a.get('/api/state')).body; console.log('stage', s.stage);
