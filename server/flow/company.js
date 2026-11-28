// Lookups shared by the flow: the company, its agents, its one thread, and the small writers
// (messages, Needs You items) that always travel with an event.
import { query } from '../db/pool.js';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';

const runner = (client) => (client ? client.query.bind(client) : query);

/** Phase 0 has one company, picked by the slug in config. */
export async function getCompany(client) {
  const { rows } = await runner(client)('select * from company where slug = $1', [config.company_slug]);
  if (!rows[0]) throw new Error('Company not found. Run "npm run setup".');
  return rows[0];
}

export async function getCompanyById(id, client) {
  const { rows } = await runner(client)('select * from company where id = $1', [id]);
  return rows[0] || null;
}

/** -> { chief, worker } agent rows. Phase 0 has exactly one of each. */
export async function getAgents(companyId, client) {
  const { rows } = await runner(client)(
    `select * from agent where company_id = $1 order by created_at`, [companyId]);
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
