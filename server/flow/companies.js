// Several companies under one owner login (CONTRACTS M.1 to M.3, M.6). The owner signs in once;
// the session carries the current company and that company's owner member, so every per-company
// route keeps reading req.session.company_id / member_id as before.
//
// A new company is built exactly as a fresh install has it after setup: the rows migrations 002
// and 003 seed, then the same applyCompanySetup the first-run setup uses. Archiving hides a
// company and stops new work in it; nothing is ever deleted.
import { query, tx } from '../db/pool.js';
import { config, agentConfig } from '../config.js';
import { logEvent } from '../events/log.js';
import { now as clockNow } from '../clock.js';
import { HttpError, conflict, notFound } from '../routes/http.js';
import { moveSession } from '../auth/sessions.js';
import { ensureThread, HIGH_SIGNAL_RED_LINES } from './company.js';
import { applyCompanySetup, companyShape } from './company-setup.js';
import { kickQueue } from './queue.js';

/** Modules a fresh install starts with (migration 002, plus 003's, which 002 already lists, plus 007's drafts and 009's google). */
export const FRESH_MODULES = Object.freeze([
  ['map', 'unlocked'],
  ['briefs', 'locked'],
  ['needs_you', 'locked'],
  ['load_map', 'locked'],
  ['drafts', 'locked'],
  ['roster', 'locked'],
  ['coaches', 'locked'],
  ['trust_ladder', 'locked'],
  ['keyring', 'locked'],
  ['scoreboard', 'locked'],
  ['morning_brief', 'locked'],
  ['vacation_test', 'locked'],
  ['google', 'locked'],
]);

// Models and caps a fresh install seeds; config overrides them, as recovery does at every start.
const SEED_AGENTS = Object.freeze({
  chief: { model: 'claude-opus-5-5', daily_cap_usd: 5 },
  'applicant-review': { model: 'claude-sonnet-5-5', daily_cap_usd: 5 },
  'general-draft': { model: 'claude-sonnet-5-5', daily_cap_usd: 5 },
});

function agentSeed(playbook) {
  const c = agentConfig(playbook);
  return { model: c.model ?? SEED_AGENTS[playbook].model, cap: c.daily_cap_usd ?? SEED_AGENTS[playbook].daily_cap_usd };
}

export function spendCapsJson() {
  return JSON.stringify({
    daily_cap_usd: config.spend?.company_daily_cap_usd,
    per_run_max_usd: config.spend?.per_run_max_usd,
    raise_step_usd: config.spend?.raise_step_usd,
  });
}

const maxActive = () => {
  const n = Math.floor(Number(config.companies?.max_active));
  return Number.isFinite(n) && n > 0 ? n : 12;
};

const lockAccount = (client, accountId) =>
  client.query('select pg_advisory_xact_lock(hashtext($1))', ['companies:' + accountId]);

/** 'Downtown Hoops Club!' -> 'downtown-hoops-club'. */
export function slugify(name) {
  const base = String(name || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 40).replace(/-+$/g, '');
  return base || 'company';
}

async function uniqueSlug(client, name) {
  const base = slugify(name);
  const { rows } = await client.query(
    `select slug from company where slug = $1 or slug like $2`, [base, base.replace(/[\\%_]/g, '\\$&') + '-%']);
  const taken = new Set(rows.map((r) => r.slug));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}-${i}`)) return `${base}-${i}`;
}

/** This account's owner member in a company, with the company. -> row (company columns + owner_member_id) or null. */
async function companyForAccount(client, accountId, companyId, { lock = false } = {}) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `select c.*, m.id as owner_member_id
       from company c join member m on m.company_id = c.id and m.role = 'owner' and m.account_id = $1
      where c.id = $2 ${lock ? 'for update of c' : ''}`, [accountId, companyId]);
  return rows[0] || null;
}

async function activeCount(client, accountId) {
  const { rows: [r] } = await client.query(
    `select count(*)::int as n from company c
      where c.archived_at is null
        and exists (select 1 from member m where m.company_id = c.id and m.role = 'owner' and m.account_id = $1)`,
    [accountId]);
  return r.n;
}

/** The per-computer Claude status (M.5) goes with a company that joins the active ones. */
async function copyClaudeStatus(client, fromCompanyId, toCompanyId) {
  await client.query(
    `insert into claude_status (company_id, state, email, plan, source, depth, message, checked_at)
     select $2, state, email, plan, source, depth, message, checked_at from claude_status where company_id = $1
     on conflict (company_id) do update set state = excluded.state, email = excluded.email, plan = excluded.plan,
       source = excluded.source, depth = excluded.depth, message = excluded.message, checked_at = excluded.checked_at`,
    [fromCompanyId, toCompanyId]);
}

/**
 * Moves the session to `target` (a companyForAccount row) and makes it the last one used.
 * Logs session.switched { from } in the target company. -> the new session fields.
 */
async function switchInTx(client, session, target) {
  await moveSession(session.id, { company_id: target.id, member_id: target.owner_member_id }, client);
  await client.query('update owner_account set last_company_id = $2 where id = $1', [session.account_id, target.id]);
  await logEvent({
    company_id: target.id, actor_type: 'member', actor_id: target.owner_member_id,
    kind: 'session.switched', subject_type: 'member', subject_id: target.owner_member_id,
    details: { from: session.company_id },
  }, client);
  return { company_id: target.id, member_id: target.owner_member_id };
}

/** Oldest active company of this account other than `exceptId`. */
async function oldestOtherActive(client, accountId, exceptId) {
  const { rows } = await client.query(
    `select c.*, m.id as owner_member_id
       from company c join member m on m.company_id = c.id and m.role = 'owner' and m.account_id = $1
      where c.archived_at is null and c.id <> $2
      order by c.created_at, c.id limit 1`, [accountId, exceptId]);
  return rows[0] || null;
}

/** GET /api/companies. Active first by created_at, then archived. */
export async function listCompanies(session) {
  const { rows } = await query(
    `select c.id, c.name, c.description, c.template, c.web_search, c.archived_at, c.created_at,
            (select count(*)::int from needs_you n where n.company_id = c.id and n.state = 'open') as needs_you
       from company c
      where exists (select 1 from member m where m.company_id = c.id and m.role = 'owner' and m.account_id = $1)
      order by (c.archived_at is not null), c.created_at, c.id`, [session.account_id]);
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description || '',
    template: r.template,
    web_search: r.web_search === true,
    archived: Boolean(r.archived_at),
    current: r.id === session.company_id,
    needs_you: r.needs_you,
    created_at: r.created_at,
  }));
}

/**
 * POST /api/companies. `setup` is parseSetupCompany's result. Builds the company in one
 * transaction, then switches the session to it. -> { company: companyShape, session }
 */
export async function createCompany({ session, setup }) {
  const out = await tx(async (client) => {
    await lockAccount(client, session.account_id);
    const { rows: [account] } = await client.query('select * from owner_account where id = $1', [session.account_id]);
    if (!account) throw new HttpError(401, 'unauthorized', 'Please log in.');
    if ((await activeCount(client, account.id)) >= maxActive()) {
      throw conflict('too_many', `You can have at most ${maxActive()} active companies. Archive one in Manage companies first.`);
    }
    if (setup.template === 'highsignal') {
      const { rows } = await client.query(`select 1 from company where template = 'highsignal' limit 1`);
      if (rows.length) {
        throw conflict('highsignal_exists', 'There is already a High Signal sample company (restore it from Manage companies if it is archived). It shares the one sample database, so there can be only one.');
      }
    }
    const { rows: [current] } = await client.query('select * from company where id = $1', [session.company_id]);
    const slug = await uniqueSlug(client, setup.name);

    // The row as the first migration seeds it; applyCompanySetup then sets what the owner chose.
    const { rows: [company] } = await client.query(
      `insert into company (name, slug, framework, red_lines, spend_caps, timezone)
       values ($1, $2, 'founder', $3, $4, $5) returning *`,
      [setup.name, slug, JSON.stringify(HIGH_SIGNAL_RED_LINES), spendCapsJson(), current?.timezone || 'America/Toronto']);
    const cid = company.id;

    // clock_timestamp() keeps the seed order (Chief, Applicant Reader, then Drafter) in created_at.
    const type = async (key, label, playbook) => (await client.query(
      `insert into task_type (company_id, key, label, playbook, created_at) values ($1, $2, $3, $4, clock_timestamp()) returning id`,
      [cid, key, label, playbook])).rows[0].id;
    const agent = async (kind, name, playbook) => {
      const s = agentSeed(playbook);
      return (await client.query(
        `insert into agent (company_id, kind, name, playbook, model, daily_cap_usd, created_at)
         values ($1, $2, $3, $4, $5, $6, clock_timestamp()) returning id`,
        [cid, kind, name, playbook, s.model, s.cap])).rows[0].id;
    };
    const applicantType = await type('applicant_review', 'Applicant review', 'applicant-review');
    const chiefId = await agent('chief', null, 'chief');
    const readerId = await agent('worker', 'Applicant Reader', 'applicant-review');
    const generalType = await type('general', 'General drafting', 'general-draft');
    const drafterId = await agent('worker', 'Drafter', 'general-draft');
    await client.query(
      `insert into trust (company_id, agent_id, task_type_id, rung, streak)
       values ($1, $2, $3, 'shadow', 0), ($1, $4, $5, 'shadow', 0)`,
      [cid, readerId, applicantType, drafterId, generalType]);
    for (const [module, status] of FRESH_MODULES) {
      await client.query('insert into module_state (company_id, module, status) values ($1, $2, $3)', [cid, module, status]);
    }

    // The account's owner in this company. The password lives on the account, not here.
    const { rows: [member] } = await client.query(
      `insert into member (company_id, name, role, password_hash, account_id) values ($1, $2, 'owner', null, $3) returning id`,
      [cid, account.name, account.id]);
    await ensureThread(client, { companyId: cid, ownerId: member.id, chiefId });
    if (current) await copyClaudeStatus(client, current.id, cid);

    const who = { company_id: cid, actor_type: 'member', actor_id: member.id };
    await logEvent({ ...who, kind: 'company.created', subject_type: 'company', subject_id: cid, details: { template: setup.template } }, client);
    // Day one starts now: owner.created carries the clock's time (logEvent stamps it), as at setup.
    await logEvent({ ...who, kind: 'owner.created', subject_type: 'member', subject_id: member.id, details: {} }, client);
    const row = await applyCompanySetup(client, { companyId: cid, memberId: member.id, setup });
    await switchInTx(client, session, { ...row, owner_member_id: member.id });
    return row;
  });
  return { company: companyShape(out) };
}

/** POST /api/companies/:id/switch. */
export async function switchCompany({ session, companyId }) {
  await tx(async (client) => {
    await lockAccount(client, session.account_id);
    const target = await companyForAccount(client, session.account_id, companyId);
    if (!target) throw notFound('No such company.');
    if (target.archived_at) throw conflict('archived', 'That company is archived. Restore it first.');
    if (target.id === session.company_id) {
      await client.query('update owner_account set last_company_id = $2 where id = $1', [session.account_id, target.id]);
      return;
    }
    await switchInTx(client, session, target);
  });
  return { ok: true };
}

/** POST /api/companies/:id/archive. Nothing is deleted; no new work starts there. */
export async function archiveCompany({ session, companyId }) {
  return tx(async (client) => {
    await lockAccount(client, session.account_id);
    const target = await companyForAccount(client, session.account_id, companyId, { lock: true });
    if (!target) throw notFound('No such company.');
    if (target.archived_at) return { ok: true, switched_to: null };
    const other = await oldestOtherActive(client, session.account_id, target.id);
    if (!other) throw conflict('last_company', 'This is your only active company. Make or restore another one before archiving it.');
    await client.query('update company set archived_at = $2 where id = $1', [target.id, clockNow()]);
    await logEvent({
      company_id: target.id, actor_type: 'member', actor_id: target.owner_member_id,
      kind: 'company.archived', subject_type: 'company', subject_id: target.id, details: {},
    }, client);
    if (target.id !== session.company_id) return { ok: true, switched_to: null };
    await switchInTx(client, session, other);
    return { ok: true, switched_to: other.id };
  });
}

/** POST /api/companies/:id/restore. */
export async function restoreCompany({ session, companyId }) {
  const restored = await tx(async (client) => {
    await lockAccount(client, session.account_id);
    const target = await companyForAccount(client, session.account_id, companyId, { lock: true });
    if (!target) throw notFound('No such company.');
    if (!target.archived_at) return null;
    if ((await activeCount(client, session.account_id)) >= maxActive()) {
      throw conflict('too_many', `You can have at most ${maxActive()} active companies. Archive one first.`);
    }
    await client.query('update company set archived_at = null where id = $1', [target.id]);
    // Its Claude status went stale while it was archived; the connection is per computer.
    if (session.company_id !== target.id) await copyClaudeStatus(client, session.company_id, target.id);
    await logEvent({
      company_id: target.id, actor_type: 'member', actor_id: target.owner_member_id,
      kind: 'company.restored', subject_type: 'company', subject_id: target.id, details: {},
    }, client);
    return target.id;
  });
  // Work that was waiting when it was archived picks up again.
  if (restored) {
    const { rows } = await query(`select 1 from task where company_id = $1 and state = 'queued' limit 1`, [restored]);
    if (rows.length) kickQueue(restored);
  }
  return { ok: true };
}

/**
 * A session whose company was archived (in another tab) moves to another active company: the
 * last one used if active, else the oldest. -> the updated session, or the same one if none.
 */
export async function moveOffArchived(session) {
  if (!session?.archived || !session.account_id) return session;
  const moved = await tx(async (client) => {
    await lockAccount(client, session.account_id);
    const { rows: [target] } = await client.query(
      `select c.*, m.id as owner_member_id, m.name as member_name
         from company c join member m on m.company_id = c.id and m.role = 'owner' and m.account_id = $1
        where c.archived_at is null
        order by (c.id = (select last_company_id from owner_account where id = $1)) desc, c.created_at, c.id
        limit 1`, [session.account_id]);
    if (!target) return null;
    const fields = await switchInTx(client, session, target);
    return { ...fields, member_name: target.member_name };
  });
  return moved ? { ...session, ...moved, archived: false } : session;
}

/** State `account` and `companies` (M.6). */
export async function accountState(session) {
  const [{ rows: [account] }, { rows: [c] }] = await Promise.all([
    query('select name from owner_account where id = $1', [session.account_id]),
    query(
      `select count(*)::int as count,
              coalesce(sum((select count(*) from needs_you n where n.company_id = c.id and n.state = 'open')
                           ) filter (where c.id <> $2), 0)::int as needs_you_elsewhere
         from company c
        where c.archived_at is null
          and exists (select 1 from member m where m.company_id = c.id and m.role = 'owner' and m.account_id = $1)`,
      [session.account_id, session.company_id]),
  ]);
  return {
    account: { name: account?.name ?? session.member_name ?? '' },
    companies: { count: c.count, needs_you_elsewhere: c.needs_you_elsewhere },
  };
}
