// One-time (and safe to repeat) setup: creates Nightshift's own Postgres cluster in
// .pgdata, the roles, both databases, runs migrations, loads the sample applicants
// and writes .env. Never prints secrets or connection strings.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { ROOT, parseEnv, loadEnv } from '../server/env.js';
import { findPgBin, pgTool } from './lib/pg-bin.js';
import { dataDir, hasCluster, isMain, IS_WIN, run, startDb } from './db-start.js';
import { migrate } from '../server/db/migrate.js';

const ENV_FILE = path.join(ROOT, '.env');
const ADMIN = 'nightshift_admin';
const APP = 'nightshift_app';
const READONLY = 'highsignal_readonly';
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const secret = () => crypto.randomBytes(24).toString('hex');

function urlFor(user, password, port, database) {
  // Hex passwords need no URL escaping; encode anyway in case .env was edited by hand.
  return `postgres://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/${database}`;
}

function passwordOf(url) {
  return decodeURIComponent(new URL(url).password);
}

/** Port is free if nothing answers on it and we can bind it ourselves. */
function portIsFree(port) {
  return new Promise((resolve) => {
    // Windows lets a second program bind 127.0.0.1 even when another one holds
    // 0.0.0.0 on the same port, so try connecting first.
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.setTimeout(1000);
    const listenTest = () => {
      const srv = net.createServer();
      srv.once('error', () => resolve(false));
      srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
    };
    sock.once('connect', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => {
      sock.destroy();
      listenTest();
    });
  });
}

async function pickPort(start = 5433) {
  for (let p = start; p < start + 100; p++) {
    if (await portIsFree(p)) return p;
  }
  throw new Error(`No free port between ${start} and ${start + 99} for the database.`);
}

function envText(c) {
  // Same layout as .env.example. NIGHTSHIFT_SIMULATE is deliberately absent: real runs by default.
  return [
    '# Written by "npm run setup". Never commit or share this file.',
    'PORT=4747',
    `PGPORT=${c.port}`,
    '',
    '# Server runtime role (read/write app tables, insert-only on event)',
    `DATABASE_URL=${c.databaseUrl}`,
    '# Cluster admin, used only by setup and migrations',
    `ADMIN_DATABASE_URL=${c.adminUrl}`,
    '# What the applicant agent reads. SELECT-only role.',
    `SAMPLE_DATABASE_URL=${c.sampleUrl}`,
    '# Folder the applicant agent may read. Swap these two for the real High Signal folder and database later.',
    'SAMPLE_PROJECT_DIR=./sample/highsignal',
    `SESSION_SECRET=${c.sessionSecret}`,
    '',
    '# Optional: where the Postgres binaries live if they are not on PATH',
    '# PG_BIN=C:\\Program Files\\PostgreSQL\\17\\bin',
    '',
    '# Leave ANTHROPIC_API_KEY unset. Phase 0 runs on the Claude plan login on this machine.',
    '# Test only: fake agent runs, clearly marked SIMULATED in the UI.',
    '# NIGHTSHIFT_SIMULATE=1',
    '',
  ].join(os.EOL);
}

/** Values from an existing .env. Secrets are reused, never regenerated. */
function readExistingEnv() {
  const e = parseEnv(fs.readFileSync(ENV_FILE, 'utf8'));
  for (const k of ['DATABASE_URL', 'ADMIN_DATABASE_URL', 'SAMPLE_DATABASE_URL']) {
    if (!e[k] || e[k].includes('CHANGE_ME')) {
      throw new Error(
        `.env exists but ${k} is missing or still says CHANGE_ME. ` +
          'If this is a fresh install, delete .env and run setup again so it can write a complete one.',
      );
    }
  }
  const admin = new URL(e.ADMIN_DATABASE_URL);
  const port = Number(e.PGPORT || admin.port || 5433);
  const sample = new URL(e.SAMPLE_DATABASE_URL);
  // If SAMPLE_DATABASE_URL was swapped to the real High Signal database, the local
  // read-only role still needs a password; never copy the real one into our cluster.
  const sampleIsLocal = sample.username === READONLY && LOCAL_HOSTS.has(sample.hostname) && Number(sample.port) === port;
  return {
    port,
    adminUrl: e.ADMIN_DATABASE_URL,
    databaseUrl: e.DATABASE_URL,
    sampleUrl: e.SAMPLE_DATABASE_URL,
    adminPassword: passwordOf(e.ADMIN_DATABASE_URL),
    appPassword: passwordOf(e.DATABASE_URL),
    readonlyPassword: sampleIsLocal ? passwordOf(e.SAMPLE_DATABASE_URL) : secret(),
  };
}

async function canConnect(url) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

async function initCluster(adminPassword) {
  const dir = dataDir();
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) {
    throw new Error(
      `${dir} exists but is not a finished database folder (an earlier setup was interrupted). ` +
        'Delete that folder and run setup again.',
    );
  }
  const pwfile = path.join(os.tmpdir(), `nightshift-pw-${crypto.randomBytes(6).toString('hex')}`);
  try {
    fs.writeFileSync(pwfile, adminPassword + '\n', { mode: 0o600, flag: 'wx' });
    // Captured output is fine here: initdb exits on its own and starts no server.
    const r = await run(
      pgTool('initdb'),
      ['-D', dir, '-U', ADMIN, `--pwfile=${pwfile}`, '-A', 'scram-sha-256', '-E', 'UTF8', '--locale=C'],
      { capture: true },
    );
    if (r.code !== 0) {
      const why = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-5).join('\n');
      throw new Error(`initdb failed:\n${why}`);
    }
  } finally {
    fs.rmSync(pwfile, { force: true });
  }
}

async function ensureRolesAndDatabases(c) {
  const client = new pg.Client({ connectionString: c.adminUrl });
  await client.connect();
  try {
    const roles = [
      [APP, c.appPassword, false],
      [READONLY, c.readonlyPassword, true],
    ];
    for (const [role, password, readOnly] of roles) {
      const { rowCount } = await client.query('select 1 from pg_roles where rolname = $1', [role]);
      if (!rowCount) {
        // Role names are our constants; the password goes through escapeLiteral.
        await client.query(`create role ${role} login password ${client.escapeLiteral(password)}`);
      }
      if (readOnly) await client.query(`alter role ${role} set default_transaction_read_only = on`);
    }

    for (const [db, role] of [['nightshift', APP], ['highsignal_sample', READONLY]]) {
      const { rowCount } = await client.query('select 1 from pg_database where datname = $1', [db]);
      if (!rowCount) await client.query(`create database ${db}`);
      // Each role reaches only its own database.
      await client.query(`revoke connect on database ${db} from public`);
      await client.query(`grant connect on database ${db} to ${role}`);
    }
  } finally {
    await client.end();
  }
}

async function ensureSampleData(c) {
  const url = new URL(c.adminUrl);
  url.pathname = '/highsignal_sample';
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    const { rows } = await client.query("select to_regclass('public.applicant') as t");
    if (!rows[0].t) {
      const dir = path.join(ROOT, 'sample', 'highsignal');
      await client.query('begin');
      try {
        await client.query(fs.readFileSync(path.join(dir, 'schema.sql'), 'utf8'));
        await client.query(fs.readFileSync(path.join(dir, 'applicants.seed.sql'), 'utf8'));
        await client.query('commit');
      } catch (err) {
        await client.query('rollback').catch(() => {});
        throw err;
      }
    }
    const count = await client.query('select count(*)::int as n from applicant');
    return count.rows[0].n;
  } finally {
    await client.end();
  }
}

export async function setup({ quiet = false } = {}) {
  const log = quiet ? () => {} : (m) => console.log(m);
  const { version } = findPgBin();
  let c;
  let wroteEnv = false;

  if (fs.existsSync(ENV_FILE)) {
    c = readExistingEnv();
  } else {
    if (hasCluster()) {
      throw new Error(
        `Found a database folder at ${dataDir()} but no .env, so its passwords are lost. ` +
          'Run "npm run db:stop", delete that folder (this deletes Nightshift\'s data), then run setup again.',
      );
    }
    const port = await pickPort(5433);
    const adminPassword = secret();
    const appPassword = secret();
    const readonlyPassword = secret();
    c = {
      port,
      adminPassword,
      appPassword,
      readonlyPassword,
      adminUrl: urlFor(ADMIN, adminPassword, port, 'postgres'),
      databaseUrl: urlFor(APP, appPassword, port, 'nightshift'),
      sampleUrl: urlFor(READONLY, readonlyPassword, port, 'highsignal_sample'),
      sessionSecret: secret() + secret(),
    };
    // Written before initdb on purpose: if anything below fails, the passwords for
    // the new cluster are already saved and the next run picks up where this one stopped.
    fs.writeFileSync(ENV_FILE, envText(c), { mode: 0o600, flag: 'wx' });
    if (!IS_WIN) fs.chmodSync(ENV_FILE, 0o600);
    wroteEnv = true;
  }
  // migrate() and the server read these from process.env. Existing values win.
  loadEnv(ENV_FILE);
  if (!process.env.PGPORT) process.env.PGPORT = String(c.port);

  let external = false;
  if (!hasCluster()) {
    // A .env without .pgdata: either someone reset the data folder (make a new
    // cluster with the saved passwords) or .env points at a Postgres we do not manage.
    if (!wroteEnv && (await canConnect(c.adminUrl))) {
      external = true;
    } else {
      log(`Creating the Nightshift database folder (PostgreSQL ${version})...`);
      await initCluster(c.adminPassword);
    }
  }
  if (!external) await startDb({ quiet: true });

  await ensureRolesAndDatabases(c);
  const applied = await migrate({ quiet: true });
  const applicants = await ensureSampleData(c);

  log('Nightshift setup is done.');
  log(`  PostgreSQL ${version}, ${external ? 'existing server' : 'own cluster'} on 127.0.0.1 port ${c.port}`);
  log('  Databases: nightshift, highsignal_sample');
  log(`  Migrations applied now: ${applied.length ? applied.join(', ') : 'none (already up to date)'}`);
  log(`  Sample applicants: ${applicants}`);
  log(`  .env: ${wroteEnv ? 'written' : 'kept as it was'}`);
  return { port: c.port, wroteEnv, applied, applicants, external };
}

if (isMain(import.meta.url)) {
  setup().catch((err) => {
    console.error(`Setup failed: ${err.message}`);
    process.exitCode = 1;
  });
}
