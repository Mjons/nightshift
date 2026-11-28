// Applies server/db/migrations/*.sql in filename order, once each.
// Runs as nightshift_admin because migrations create tables and grant to the app role.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../env.js';
import { adminPool } from './pool.js';

const DIR = path.join(ROOT, 'server', 'db', 'migrations');
// Any constant works; it only has to be the same for every Nightshift process,
// so two starts at once cannot apply the same file twice.
const LOCK_KEY = 74747001;

/** @returns {Promise<string[]>} filenames applied by this call */
export async function migrate({ quiet = false } = {}) {
  const log = quiet ? () => {} : (m) => console.log(m);
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
  const db = adminPool('nightshift');
  const client = await db.connect();
  const applied = [];
  try {
    await client.query('select pg_advisory_lock($1)', [LOCK_KEY]);
    await client.query(`create table if not exists schema_migrations (
      filename   text primary key,
      applied_at timestamptz not null default now()
    )`);
    const { rows } = await client.query('select filename from schema_migrations');
    const done = new Set(rows.map((r) => r.filename));

    for (const f of files) {
      if (done.has(f)) continue;
      const sql = fs.readFileSync(path.join(DIR, f), 'utf8');
      try {
        await client.query('begin');
        await client.query(sql);
        await client.query('insert into schema_migrations (filename) values ($1)', [f]);
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => {});
        throw new Error(`Migration ${f} failed: ${err.message}`);
      }
      applied.push(f);
      log(`Applied migration ${f}`);
    }

    // 001 grants the app role every table in public, which would include this
    // bookkeeping table. The server has no business writing to it.
    const role = await client.query("select 1 from pg_roles where rolname = 'nightshift_app'");
    if (role.rowCount) await client.query('revoke all on schema_migrations from nightshift_app');
  } finally {
    await client.query('select pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => {});
    client.release();
    await db.end();
  }
  return applied;
}

function isMain() {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(import.meta.url);
  let arg = path.resolve(process.argv[1]);
  try {
    arg = fs.realpathSync(arg);
  } catch {}
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
}

if (isMain()) {
  migrate()
    .then((applied) => {
      console.log(applied.length ? `${applied.length} migration(s) applied.` : 'Database is up to date.');
    })
    .catch((err) => {
      console.error(err.message);
      process.exitCode = 1;
    });
}
