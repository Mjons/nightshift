import pg from '/home/claude/nightshift/node_modules/pg/lib/index.js';
import fs from 'node:fs';
const dir = process.argv[2]; const key = process.argv[3] || 'SAMPLE_DATABASE_URL';
const env = Object.fromEntries(fs.readFileSync(dir+'/.env','utf8').split(/\r?\n/).filter(l=>l.includes('=')&&!l.startsWith('#')).map(l=>[l.slice(0,l.indexOf('=')),l.slice(l.indexOf('=')+1)]));
const c = new pg.Client({connectionString: env[key]}); await c.connect();
const r = await c.query(process.argv[4] || "select id, full_name, status from applicant order by submitted_at, id");
console.log(r.rows.map(x=>JSON.stringify(x)).join('\n')); await c.end();
