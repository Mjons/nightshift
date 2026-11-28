// Lookups shared by the flow: the company, its agents, its one thread, and the small writers
// (messages, Needs You items) that always travel with an event.
import fs from 'node:fs';
import { query } from '../db/pool.js';
import { config } from '../config.js';
import { env, resolveFromRoot } from '../env.js';
import { logEvent } from '../events/log.js';

const runner = (client) => (client ? client.query.bind(client) : query);

/**
 * The company row the first migration seeded (the slug in config, else the oldest row). Only
 * first-run setup uses it, and State without a session before any owner exists. Everything else
 * finds the company from the session (M.1): there is no longer one "the" company.
 */
export async function seededCompany(client) {
  const run = runner(client);
  let { rows } = await run('select * from company where slug = $1', [config.company_slug]);
  if (!rows[0]) ({ rows } = await run('select * from company order by created_at, id limit 1'));
  if (!rows[0]) throw new Error('Company not found. Run "npm run setup".');
  return rows[0];
}

/** Old name, kept only so older tests that set up the seeded company keep working. Server code must not use it. */
export const getCompany = seededCompany;

/** The one owner login (M.1), or null before setup. */
export async function getAccount(client) {
  const { rows } = await runner(client)('select * from owner_account order by created_at limit 1');
  return rows[0] || null;
}

/** Companies that are not archived, oldest first. */
export async function activeCompanies(client) {
  const { rows } = await runner(client)(
    'select * from company where archived_at is null order by created_at, id');
  return rows;
}

/** Read fresh from the database: a company object handed around can be older than an archive. */
export async function isArchived(companyId, client) {
  if (!companyId) return false;
  const { rows } = await runner(client)('select archived_at from company where id = $1', [companyId]);
  return Boolean(rows[0]?.archived_at);
}

/**
 * The company a sign-in opens (M.1): the last one used if it is still active, else the oldest
 * active company that has this account's owner in it. -> { company, member } or null.
 */
export async function openingCompany(accountId, client) {
  const run = runner(client);
  const { rows } = await run(
    `select c.*, m.id as owner_member_id
       from company c join member m on m.company_id = c.id and m.role = 'owner' and m.account_id = $1
      where c.archived_at is null
      order by (c.id = (select last_company_id from owner_account where id = $1)) desc, c.created_at, c.id
      limit 1`, [accountId]);
  return rows[0] || null;
}

/** The High Signal sample's own red lines, as the first migration seeds them. */
export const HIGH_SIGNAL_RED_LINES = Object.freeze([
  'No agent accepts an applicant.',
  'No agent rejects an applicant.',
  'No agent contacts an applicant.',
]);

export async function getCompanyById(id, client) {
  const { rows } = await runner(client)('select * from company where id = $1', [id]);
  return rows[0] || null;
}

export const TEMPLATES = Object.freeze(['blank', 'highsignal']);

/**
 * True only for the High Signal sample. The sample feed, standing applicant briefs, applicant
 * review and the mark_reviewed action exist only there, so anything else (a blank company, a
 * row with no template) never touches the sample applications database. Fail closed.
 */
export function isHighSignal(company) {
  return company?.template === 'highsignal';
}

/**
 * Same check for code that touches the sample database. It reads the template from the database,
 * because a company object handed around (the ticker's, a test's) can be partial or older than setup.
 */
export async function usesSampleData(company, client) {
  if (!company?.id) return false;
  const { rows } = await runner(client)('select template from company where id = $1', [company.id]);
  return isHighSignal(rows[0]);
}

/**
 * The folder agents may read (sample_dir in jobs, the policy's read dir): the company's own
 * folder if set, else the High Signal project folder for that template, else Nightshift's own
 * workspace folder, made on first use so a fresh install has somewhere to point.
 * `create: false` only reports the path (State builds it on every request).
 */
export function companyFolder(company, { create = true } = {}) {
  if (company?.workspace_dir) return company.workspace_dir;
  if (isHighSignal(company)) return resolveFromRoot(env('SAMPLE_PROJECT_DIR'));
  const dir = resolveFromRoot(config.company_defaults?.workspace_dir || './workspace');
  if (create) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** -> { chief, worker } agent rows. Retired agents are kept for history but never picked. */
export async function getAgents(companyId, client) {
  const { rows } = await runner(client)(
    `select * from agent where company_id = $1 and not retired order by created_at`, [companyId]);
  return {
    chief: rows.find((a) => a.kind === 'chief') || null,
    worker: rows.find((a) => a.kind === 'worker' && a.playbook === 'applicant-review') || rows.find((a) => a.kind === 'worker') || null,
  };
}

export async function getOwner(companyId, client) {
  const { rows } = await runner(client)(
    `select * from member where company_id = $1 and role = 'owner'`, [companyId]);
  return rows[0] || null;
}

export async function getTaskType(companyId, key, client) {
  const { rows } = await runner(client)(
    'select * from task_type where company_id = $1 and key = $2', [companyId, key]);
  return rows[0] || null;
}

/** One thread per company, with the owner and Chief as participants. Idempotent. */
export async function ensureThread(client, { companyId, ownerId, chiefId }) {
  let { rows } = await client.query(
    'select id from thread where company_id = $1 order by created_at limit 1', [companyId]);
  let threadId = rows[0]?.id;
  if (!threadId) {
    ({ rows } = await client.query(
      `insert into thread (company_id, title) values ($1, 'Chief') returning id`, [companyId]));
    threadId = rows[0].id;
  }
  await client.query(
    `insert into thread_participant (thread_id, company_id, participant_type, participant_id)
     values ($1, $2, 'member', $3), ($1, $2, 'agent', $4)
     on conflict do nothing`,
    [threadId, companyId, ownerId, chiefId],
  );
  return threadId;
}

export async function getThreadId(companyId, client) {
  const { rows } = await runner(client)(
    'select id from thread where company_id = $1 order by created_at limit 1', [companyId]);
  return rows[0]?.id || null;
}

/** Inserts one message into the company thread. Callers log the event that caused it. */
export async function postMessage(client, { companyId, authorType, authorId, kind = 'text', body, meta = {} }) {
  const threadId = await getThreadId(companyId, client);
  if (!threadId) throw new Error('No thread for this company.');
  const { rows } = await runner(client)(
    // clock_timestamp(), not the column default now(): two messages posted in one transaction
    // must keep the order they were written in.
    `insert into message (company_id, thread_id, author_type, author_id, kind, body, meta, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, clock_timestamp()) returning *`,
    [companyId, threadId, authorType, authorId, kind, body, JSON.stringify(meta)],
  );
  return rows[0];
}

/** Opens a Needs You item and logs needs_you.opened in the same breath. */
export async function openNeedsYou(client, { companyId, kind, taskId = null, agentId = null, title, body = {}, extraDetails = {} }) {
  const { rows } = await runner(client)(
    `insert into needs_you (company_id, kind, task_id, agent_id, title, body)
     values ($1, $2, $3, $4, $5, $6) returning *`,
    [companyId, kind, taskId, agentId, title, JSON.stringify(body)],
  );
  const item = rows[0];
  await logEvent({
    company_id: companyId, actor_type: 'system', kind: 'needs_you.opened',
    subject_type: 'needs_you', subject_id: item.id, details: { kind, ...extraDetails },
  }, client);
  return item;
}
