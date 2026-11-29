// Throwaway database for tests: all migrations applied, app role granted.
// Call createTestDb() BEFORE importing anything that calls pool(), because it
// points process.env.DATABASE_URL at the new database.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ROOT, env } from '../../server/env.js';
import { adminPool } from '../../server/db/pool.js';

const MIGRATIONS = path.join(ROOT, 'server', 'db', 'migrations');

export async function createTestDb() {
  // Tests never use the owner's real Google client from .env (Phase 1.7). An empty value counts as
  // unset and keeps .env from filling it in. test/google.test.js sets its own fake one.
  process.env.GOOGLE_CLIENT_ID = '';
  process.env.GOOGLE_CLIENT_SECRET = '';
  const name = 'nightshift_test_' + crypto.randomBytes(5).toString('hex');
  const admin = adminPool();
  await admin.query(`create database ${name}`);
  await admin.query(`grant connect on database ${name} to nightshift_app`);

  const db = adminPool(name);
  const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    await db.query(fs.readFileSync(path.join(MIGRATIONS, f), 'utf8'));
  }
  await db.end();

  const url = new URL(env('DATABASE_URL'));
  url.pathname = '/' + name;
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url.toString();

  return {
    name,
    async drop() {
      process.env.DATABASE_URL = previous;
      await admin.query(`drop database if exists ${name} with (force)`);
      await admin.end();
    },
  };
}
