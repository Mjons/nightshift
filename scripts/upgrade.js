// Brings an existing install up to the current phase. Safe to run on every start.
// Phase 1 adds:
//   - KEYRING_KEY in .env: encrypts Keyring grants at rest.
//   - highsignal_status_writer: a role that can only change applicant.status in the sample
//     database. Its URL (SAMPLE_STATUS_URL) is what a Keyring grant hands to the server when
//     the owner approves "mark applicants reviewed". Agents never see it.
// Never prints secrets.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { ROOT, parseEnv } from '../server/env.js';

const ENV_FILE = path.join(ROOT, '.env');
const WRITER = 'highsignal_status_writer';

function appendEnv(lines) {
  const text = fs.readFileSync(ENV_FILE, 'utf8');
  const sep = text.endsWith('\n') ? '' : os.EOL;
  fs.appendFileSync(ENV_FILE, sep + lines.join(os.EOL) + os.EOL);
  for (const l of lines) {
    const i = l.indexOf('=');
    if (i > 0 && !l.startsWith('#')) process.env[l.slice(0, i)] = l.slice(i + 1);
  }
}

/** True when SAMPLE_DATABASE_URL is the local sample database this install manages. */
function sampleIsOurs(e) {
  try {
    const s = new URL(e.SAMPLE_DATABASE_URL);
    const a = new URL(e.ADMIN_DATABASE_URL);
    return s.pathname === '/highsignal_sample' && s.hostname === a.hostname && s.port === a.port;
  } catch {
    return false;
  }
}

export async function upgrade({ quiet = false } = {}) {
  const log = quiet ? () => {} : (m) => console.log(m);
  if (!fs.existsSync(ENV_FILE)) return { changed: false };
  const e = parseEnv(fs.readFileSync(ENV_FILE, 'utf8'));
  const add = [];

  if (!e.KEYRING_KEY) {
    add.push('# Encrypts Keyring grants in the database. Losing it means re-approving grants.');
    add.push(`KEYRING_KEY=${crypto.randomBytes(32).toString('hex')}`);
  }

  if (!e.SAMPLE_STATUS_URL && sampleIsOurs(e)) {
    const password = crypto.randomBytes(24).toString('hex');
    const admin = new URL(e.ADMIN_DATABASE_URL);
    const client = new pg.Client({ connectionString: admin.toString() });
    await client.connect();
    try {
      const { rowCount } = await client.query('select 1 from pg_roles where rolname = $1', [WRITER]);
      if (rowCount) await client.query(`alter role ${WRITER} login password ${client.escapeLiteral(password)}`);
      else await client.query(`create role ${WRITER} login password ${client.escapeLiteral(password)}`);
      await client.query(`grant connect on database highsignal_sample to ${WRITER}`);
    } finally {
      await client.end();
    }
    admin.pathname = '/highsignal_sample';
    const sample = new pg.Client({ connectionString: admin.toString() });
    await sample.connect();
    try {
      await sample.query(`grant usage on schema public to ${WRITER}`);
      // Column-level: it can see which applicant it is changing and set status. Nothing else.
      await sample.query(`grant select (id, status) on applicant to ${WRITER}`);
      await sample.query(`grant update (status) on applicant to ${WRITER}`);
    } finally {
      await sample.end();
    }
    const url = new URL(e.SAMPLE_DATABASE_URL);
    url.username = WRITER;
    url.password = password;
    add.push('# Used only through a Keyring grant you approve. Can change applicant status, nothing else.');
    add.push(`SAMPLE_STATUS_URL=${url.toString()}`);
  }

  if (add.length) {
    appendEnv(add);
    log('Upgraded .env for Phase 1 (Keyring key and the status-only database role).');
  }
  return { changed: add.length > 0 };
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isMain) {
  upgrade().catch((err) => {
    console.error(`Upgrade failed: ${err.message.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[url]')}`);
    process.exitCode = 1;
  });
}
