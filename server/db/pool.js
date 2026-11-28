// Three connections, three roles:
//   pool        nightshift_app       the server. Insert-only on event.
//   adminPool   nightshift_admin     setup and migrations only.
//   samplePool  highsignal_readonly  what agents read. SELECT only.
import pg from 'pg';
import { env } from '../env.js';

const { Pool } = pg;

let _pool;
export function pool() {
  if (!_pool) _pool = new Pool({ connectionString: env('DATABASE_URL'), max: 10 });
  return _pool;
}

export function query(text, params) {
  return pool().query(text, params);
}

/** Run fn(client) inside one transaction. */
export async function tx(fn) {
  const client = await pool().connect();
  try {
    await client.query('begin');
    const out = await fn(client);
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function adminPool(database) {
  const url = new URL(env('ADMIN_DATABASE_URL'));
  if (database) url.pathname = '/' + database;
  return new Pool({ connectionString: url.toString(), max: 2 });
}

let _sample;
export function samplePool() {
  if (!_sample) _sample = new Pool({ connectionString: env('SAMPLE_DATABASE_URL'), max: 3 });
  return _sample;
}

export async function closePools() {
  await Promise.all([_pool?.end(), _sample?.end()].filter(Boolean));
  _pool = undefined;
  _sample = undefined;
}
