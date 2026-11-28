// The sample feed, against a throwaway sample database of its own. The dev highsignal_sample
// is shared with other test runs, so this file never writes to it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTestDb } from './helpers/testdb.js';

let db;
let m;
let admin;
let sampleName;
let sample;
let company;
const saved = {};

before(async () => {
  db = await createTestDb();
  m = {
    env: await import('../server/env.js'),
    pool: await import('../server/db/pool.js'),
    clock: await import('../server/clock.js'),
    feeder: await import('../server/guide/feeder.js'),
  };
  sampleName = 'hs_feed_test_' + crypto.randomBytes(5).toString('hex');
  admin = m.pool.adminPool();
  await admin.query(`create database ${sampleName}`);
  sample = m.pool.adminPool(sampleName);
  await sample.query(fs.readFileSync(path.join(m.env.ROOT, 'sample', 'highsignal', 'schema.sql'), 'utf8'));

  saved.SAMPLE_DATABASE_URL = process.env.SAMPLE_DATABASE_URL;
  const url = new URL(process.env.SAMPLE_DATABASE_URL);
  url.pathname = '/' + sampleName;
  process.env.SAMPLE_DATABASE_URL = url.toString();
  // The feed runs only for the High Signal template, which setup would have set.
  ({ rows: [company] } = await m.pool.query(`update company set template = 'highsignal' where slug = 'high-signal' returning *`));
});

after(async () => {
  process.env.SAMPLE_DATABASE_URL = saved.SAMPLE_DATABASE_URL;
  m.clock.setOffset(0);
  await sample.end();
  await m.pool.closePools();
  await new Promise((r) => setTimeout(r, 250));
  await admin.query(`drop database if exists ${sampleName} with (force)`);
  await admin.end();
  await db.drop();
});

const rows = async () => (await sample.query('select id, status, submitted_at from applicant order by id')).rows;
const fedEvents = async () => (await m.pool.query(
  `select details from event where company_id = $1 and kind = 'sample.fed' order by id`, [company.id])).rows;

test('the feed refuses anything but the local sample database', async () => {
  // Pointed at a database that is not named highsignal_sample: nothing happens.
  assert.equal(m.feeder.feedTarget().reason, 'not_sample');
  assert.equal(await m.feeder.feedSample(company), 0);

  const good = process.env.SAMPLE_DATABASE_URL;
  const other = new URL(good);
  other.port = String(Number(other.port || 5432) + 1);
  process.env.SAMPLE_DATABASE_URL = other.toString();
  assert.equal(m.feeder.feedTarget(sampleName).reason, 'not_local');
  assert.equal(await m.feeder.feedSample(company, { database: sampleName }), 0);
  other.port = new URL(good).port;
  other.hostname = 'db.example.com';
  process.env.SAMPLE_DATABASE_URL = other.toString();
  assert.equal(m.feeder.feedTarget(sampleName).reason, 'not_local');
  process.env.SAMPLE_DATABASE_URL = good;

  assert.equal(m.feeder.feedTarget(sampleName).db, sampleName);
  assert.equal(await m.feeder.feedSample(company, { database: sampleName, perDay: 0 }), 0);
  assert.deepEqual(await rows(), []);
  assert.deepEqual(await fedEvents(), []);
});

test('the feed adds the next applicants from the pool, skips ones already there, and stops when used up', async () => {
  const pool = m.feeder.loadPool();
  assert.ok(pool.length >= 4);
  m.clock.advance(5 * 86_400_000);
  const t0 = m.clock.now().getTime();

  assert.equal(await m.feeder.feedSample(company, { database: sampleName }), 2);
  let r = await rows();
  assert.deepEqual(r.map((x) => x.id), [pool[0].id, pool[1].id]);
  assert.ok(r.every((x) => x.status === 'new'));
  assert.ok(r.every((x) => Math.abs(x.submitted_at.getTime() - t0) < 5000), 'submitted_at comes from the clock');
  assert.deepEqual((await fedEvents())[0].details, { count: 2, ids: [pool[0].id, pool[1].id] });

  // An applicant already in the table (say, typed in by hand) is skipped, not duplicated.
  await sample.query(
    `insert into applicant (id, full_name, email, status, submitted_at) values ($1, 'Already here', 'x@example.com', 'reviewed', now())`,
    [pool[2].id]);
  assert.equal(await m.feeder.feedSample(company, { database: sampleName }), 2);
  r = await rows();
  assert.deepEqual(r.map((x) => x.id), [pool[0].id, pool[1].id, pool[2].id, pool[3].id, pool[4].id]);
  assert.equal(r.find((x) => x.id === pool[2].id).status, 'reviewed', 'untouched');

  const left = pool.length - 5;
  assert.equal(await m.feeder.feedSample(company, { database: sampleName, perDay: 100 }), left);
  assert.equal((await rows()).length, pool.length);
  const before = (await fedEvents()).length;
  assert.equal(await m.feeder.feedSample(company, { database: sampleName }), 0, 'pool used up');
  assert.equal((await fedEvents()).length, before, 'nothing logged when nothing was added');
});
