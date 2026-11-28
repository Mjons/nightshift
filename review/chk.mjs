import { api } from './api.mjs';
const a = api(4770); await a.post('/api/login',{password:'review-pass-1'});
const s=(await a.get('/api/state')).body;
console.log(JSON.stringify({stage:s.stage, chief:s.chief?.name, day:s.day, modules:s.modules, offer:s.offer, agents:s.agents?.map(x=>x.name), tasks:s.tasks?.length}));
