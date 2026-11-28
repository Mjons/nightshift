// Database guarantees: the append-only log, company_id everywhere, the read-only
// sample role, role isolation, and the seed. Runs against the dev Postgres from .env.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createTestDb } from './helpers/testdb.js';

// createTestDb must run before anything calls pool(), so the rest is imported after it.
const testDb = await createTestDb();
const { query, adminPool, samplePool, closePools } = await import('../server/db/pool.js');
const { logEvent, bus } = await import('../server/events/log.js');

let admin;
let companyId;

before(async () => {
  admin = adminPool(testDb.name);
  const { rows } = await query('select id from company');
  companyId = rows[0].id;
});

after(async () => {
  await admin.end();
  await closePools();
  await testDb.drop();
});

async function anEvent() {
  return logEvent({ company_id: companyId, actor_type: 'system', kind: 'test.ping', details: { n: 1 } });
}

test('logEvent inserts a row, returns it with an id, and the bus emits it', async () => {
  const heard = new Promise((resolve) => bus.once('event', resolve));
  const row = await anEvent();
  assert.ok(row.id, 'row has an id');
  assert.equal(row.kind, 'test.ping');
  assert.deepEqual(row.details, { n: 1 });
  const emitted = await heard;
  assert.equal(String(emitted.id), String(row.id));
});

test('event rejects UPDATE, DELETE and TRUNCATE as nightshift_app', async () => {
  const row = await anEvent();
  for (const sql of [
    ['update event set kind = $1 where id = $2', ['changed', row.id]],
    ['delete from event where id = $1', [row.id]],
    ['truncate event', []],
  ]) {
    await assert.rejects(query(sql[0], sql[1]), (err) => err.code === '42501', sql[0]);
  }
});

test('event rejects UPDATE, DELETE and TRUNCATE even for the table owner (trigger)', async () => {
  const row = await anEvent();
  await assert.rejects(admin.query('update event set kind = $1 where id = $2', ['changed', row.id]), /append-only/);
  await assert.rejects(admin.query('delete from event where id = $1', [row.id]), /append-only/);
  await assert.rejects(admin.query('truncate event'), /append-only/);
  const { rows } = await admin.query('select kind from event where id = $1', [row.id]);
  assert.equal(rows[0].kind, 'test.ping');
});

test('every table in public has a company_id column', async () => {
  const { rows } = await admin.query(`
    select t.table_name
    from information_schema.tables t
    where t.table_schema = 'public' and t.table_type = 'BASE TABLE'
      and t.table_name <> 'schema_migrations'  -- migration bookkeeping, not company data
      and t.table_name <> 'owner_account'      -- the one owner login, above all companies (AGENTS.md)
      and not exists (
        select 1 from information_schema.columns c
        where c.table_schema = 'public' and c.table_name = t.table_name and c.column_name = 'company_id'
      )`);
  assert.deepEqual(rows.map((r) => r.table_name), []);
  const count = await admin.query(
    "select count(*)::int as n from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'",
  );
  assert.ok(count.rows[0].n >= 10, 'schema has its tables');
});

test('highsignal_readonly can read the 6 applicants and cannot change them', async () => {
  const sample = samplePool();
  const { rows } = await sample.query('select id from applicant order by id');
  assert.equal(rows.length, 6);
  const writes = [
    "insert into applicant (id, full_name, email, submitted_at) values ('x-1', 'X', 'x@x.example', now())",
    "update applicant set status = 'reviewed'",
    'delete from applicant',
  ];
  for (const sql of writes) {
    await assert.rejects(sample.query(sql), sql);
  }
  // Read-only even inside an explicit read-write transaction: the grants alone stop it.
  const client = await sample.connect();
  try {
    await client.query('begin read write');
    await assert.rejects(client.query("update applicant set status = 'reviewed'"), /permission denied/);
  } finally {
    await client.query('rollback').catch(() => {});
    client.release();
  }
});

test('nightshift_app cannot connect to highsignal_sample', async () => {
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = '/highsignal_sample';
  const client = new pg.Client({ connectionString: url.toString() });
  await assert.rejects(client.connect(), /permission denied for database/);
  await client.end().catch(() => {});
});

test('seed: one company, one unnamed chief, two workers (Phase 1 adds the Drafter), trust at shadow', async () => {
  const one = async (sql) => (await query(sql)).rows;
  assert.equal((await one('select * from company')).length, 1);
  const chiefs = await one("select * from agent where kind = 'chief'");
  assert.equal(chiefs.length, 1);
  assert.equal(chiefs[0].name, null);
  const workers = await one("select playbook from agent where kind = 'worker' order by playbook");
  assert.deepEqual(workers.map((w) => w.playbook), ['applicant-review', 'general-draft']);
  const trust = await one('select * from trust');
  assert.equal(trust.length, 2);
  assert.ok(trust.every((t) => t.rung === 'shadow'));
});
