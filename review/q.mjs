import pg from '/home/claude/nightshift/node_modules/pg/lib/index.js';
import fs from 'node:fs';
const dir = process.argv[2]; const key = process.argv[3];
const env = Object.fromEntries(fs.readFileSync(dir+'/.env','utf8').split(/\r?\n/).filter(l=>l.includes('=')&&!l.startsWith('#')).map(l=>[l.slice(0,l.indexOf('=')),l.slice(l.indexOf('=')+1)]));
const c = new pg.Client({connectionString: env[key]}); await c.connect();
try { const r = await c.query(process.argv[4]); console.log(r.rows.map(x=>JSON.stringify(x)).join('\n')); } catch(e){ console.log('ERR', e.message.replace(/postgres:\/\/\S+/g,'<url>')); }
await c.end();
