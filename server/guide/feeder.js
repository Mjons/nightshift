// The sample feed: a couple of invented applicants arrive each day, so the standing brief has
// fresh work and the Roster and Trust Ladder triggers can be earned on sample data.
//
// This is the only code besides a Keyring action that writes to the sample database. It runs
// only against the local highsignal_sample (same host and port as the admin login), so it can
// never write to a real applications store that SAMPLE_DATABASE_URL might point at.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../env.js';
import { config } from '../config.js';
import { adminPool } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { now as clockNow } from '../clock.js';
import { usesSampleData, isArchived } from '../flow/company.js';

export const SAMPLE_DB = 'highsignal_sample';
const POOL_FILE = path.join(ROOT, 'sample', 'highsignal', 'applicants.pool.json');

const COLUMNS = ['id', 'full_name', 'email', 'company', 'role_title', 'company_revenue', 'website',
  'linkedin_url', 'why_join', 'track_record', 'referral_source'];

export function loadPool(file = POOL_FILE) {
  return JSON.parse(fs.readFileSync(file, 'utf8')).applicants || [];
}

const portOf = (u) => u.port || '5432';

/**
 * -> the database name to feed, or null with a reason when the feed must not run.
 * `expected` is the sample database name; tests pass their own throwaway one.
 */
export function feedTarget(expected = SAMPLE_DB) {
  const sampleUrl = process.env.SAMPLE_DATABASE_URL;
  const adminUrl = process.env.ADMIN_DATABASE_URL;
  if (!sampleUrl || !adminUrl) return { db: null, reason: 'not_configured' };
  let s;
  let a;
  try {
    s = new URL(sampleUrl);
    a = new URL(adminUrl);
  } catch {
    return { db: null, reason: 'bad_url' };
  }
  const db = decodeURIComponent(s.pathname.replace(/^\//, ''));
  if (db !== expected) return { db: null, reason: 'not_sample' };
  if (s.hostname.toLowerCase() !== a.hostname.toLowerCase() || portOf(s) !== portOf(a)) {
    return { db: null, reason: 'not_local' };
  }
  return { db, reason: null };
}

/**
 * Adds the next `sample_feed.per_day` pool applicants that are not in the table yet.
 * -> number added. opts: { database, perDay, pool } for tests.
 */
export async function feedSample(company, opts = {}) {
  // Invented applicants are part of the High Signal sample only. Any other company never writes
  // to (or reads) the sample database.
  if (!(await usesSampleData(company))) return 0;
  // M.3: an archived company does nothing.
  if (await isArchived(company.id)) return 0;
  const perDay = Number(opts.perDay ?? config.sample_feed?.per_day ?? 0);
  if (!(perDay > 0)) return 0;
  const { db } = feedTarget(opts.database || SAMPLE_DB);
  if (!db) return 0;
  const applicants = opts.pool || loadPool();
  if (!applicants.length) return 0;

  const admin = adminPool(db);
  const ids = [];
  try {
    const { rows } = await admin.query(
      'select id from applicant where id = any($1)', [applicants.map((a) => a.id)]);
    const have = new Set(rows.map((r) => r.id));
    const next = applicants.filter((a) => !have.has(a.id)).slice(0, perDay);
    // The pool is used up: nothing to add, nothing to log.
    if (!next.length) return 0;
    const submittedAt = clockNow();
    for (const a of next) {
      const values = COLUMNS.map((c) => a[c] ?? null);
      const params = COLUMNS.map((_, i) => `$${i + 1}`).join(', ');
      const { rowCount } = await admin.query(
        `insert into applicant (${COLUMNS.join(', ')}, status, submitted_at)
         values (${params}, 'new', $${COLUMNS.length + 1})
         on conflict (id) do nothing`,
        [...values, submittedAt]);
      if (rowCount) ids.push(a.id);
    }
  } finally {
    await admin.end();
  }
  if (ids.length) {
    await logEvent({
      company_id: company.id, actor_type: 'system', kind: 'sample.fed',
      details: { count: ids.length, ids },
    });
  }
  return ids.length;
}
