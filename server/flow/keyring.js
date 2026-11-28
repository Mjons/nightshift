// The Keyring: scoped, expiring grants the owner approves. A grant is the only way an outward
// action can run. It holds the status-only database login (SAMPLE_STATUS_URL), encrypted at rest,
// and it is never returned by any API. Revoked and expired grants have their ciphertext wiped.
import { config } from '../config.js';
import { query, tx } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { now } from '../clock.js';
import { HttpError, badRequest, conflict, notFound } from '../routes/http.js';
import { encryptSecret } from './crypto.js';
import { actionDef, actionLabel, runBlockedActions } from './actions.js';
import { isArchived } from './company.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;

/** Where each action's credential comes from. Only the server reads these, never an agent. */
const CREDENTIAL_ENV = Object.freeze({ mark_reviewed: 'SAMPLE_STATUS_URL' });

function grantDays(subject, tweak) {
  const max = Math.floor(Number(config.keyring?.max_days)) || 30;
  const def = Math.floor(Number(config.keyring?.default_days)) || 7;
  let days = def;
  if (tweak && tweak.days !== undefined && tweak.days !== null && tweak.days !== '') {
    days = Number(tweak.days);
    if (!Number.isInteger(days) || days < 1) throw badRequest('Days must be a whole number of at least 1.');
  } else if (Number.isInteger(Number(subject.days)) && Number(subject.days) >= 1) {
    days = Number(subject.days);
  }
  return Math.min(days, max);
}

/**
 * Accept effect for a keyring offer, inside the guide engine's transaction.
 * offer.subject = { agent_id, task_type_id, type, action, action_label, scope_label, days }.
 * Creates the grant, logs grant.created, then runs that agent's blocked actions of that kind.
 */
export async function grantFromOffer(client, { company, offer, tweak, memberId }) {
  const s = offer?.subject || {};
  const def = actionDef(s.action);
  if (!def) throw new HttpError(400, 'bad_offer', 'This offer does not name an action Nightshift knows.');
  if (!UUID.test(String(s.agent_id || ''))) throw new HttpError(400, 'bad_offer', 'This offer does not name an agent.');
  const { rows: [agent] } = await client.query(
    `select id from agent where id = $1 and company_id = $2 and kind = 'worker'`, [s.agent_id, company.id]);
  if (!agent) throw new HttpError(400, 'bad_offer', 'This offer names an agent that does not exist.');

  // The grant is scoped to one task type: the one the offer names, else the action's own type.
  let taskTypeId = UUID.test(String(s.task_type_id || '')) ? s.task_type_id : null;
  const { rows: [tt] } = await client.query(
    `select id, key from task_type where company_id = $1 and ${taskTypeId ? 'id = $2' : 'key = $2'}`,
    [company.id, taskTypeId || def.task_type]);
  if (!tt || tt.key !== def.task_type) throw new HttpError(400, 'bad_offer', 'This offer names the wrong kind of work for that action.');
  taskTypeId = tt.id;

  const days = grantDays(s, tweak);
  const secret = process.env[CREDENTIAL_ENV[s.action]];
  if (!secret) {
    throw new HttpError(503, 'keyring_unavailable',
      'The status-only database login is not set up, so no grant was made. Restart Nightshift to run the upgrade step.');
  }
  const credential = encryptSecret(secret); // throws a plain KeyringError on a bad KEYRING_KEY

  const at = now();
  const expiresAt = new Date(at.getTime() + days * DAY_MS);
  const offerId = UUID.test(String(offer?.id || '')) ? offer.id : null;
  const { rows: [grant] } = await client.query(
    `insert into access_grant (company_id, agent_id, credential, scope, expires_at, approver_member_id,
                               created_at, task_type_id, action, offer_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id, expires_at`,
    [company.id, s.agent_id, credential, def.scope_label, expiresAt, memberId || null, at, taskTypeId, s.action, offerId]);
  await logEvent({
    company_id: company.id, actor_type: 'member', actor_id: memberId || null, kind: 'grant.created',
    details: { grant_id: grant.id, agent_id: s.agent_id, action: s.action, scope: def.scope_label, days, expires_at: expiresAt.toISOString() },
  }, client);

  const ran = await runBlockedActions(client, { company, agentId: s.agent_id, action: s.action });
  return { grant_id: grant.id, days, expires_at: expiresAt, ...ran };
}

/** Logs grant.expired once for every grant whose time ran out. -> number newly expired */
export async function expireGrants(company) {
  // M.3: an archived company does nothing; its grants are expired on the first tick after a restore.
  if (await isArchived(company.id)) return 0;
  return tx(async (client) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', ['keyring_expire:' + company.id]);
    const { rows } = await client.query(
      `select g.id, g.action from access_grant g
        where g.company_id = $1 and g.revoked_at is null and g.expires_at <= $2
          and not exists (select 1 from event e where e.company_id = $1 and e.kind = 'grant.expired'
                            and e.details->>'grant_id' = g.id::text)
        order by g.expires_at, g.id`,
      [company.id, now()]);
    for (const g of rows) {
      // A dead grant has no reason to keep a working login, even encrypted.
      await client.query(`update access_grant set credential = '' where id = $1`, [g.id]);
      await logEvent({
        company_id: company.id, actor_type: 'system', kind: 'grant.expired', details: { grant_id: g.id, action: g.action },
      }, client);
    }
    return rows.length;
  });
}

export async function keyringUnlocked(companyId, client) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `select status from module_state where company_id = $1 and module = 'keyring'`, [companyId]);
  return rows[0]?.status === 'unlocked';
}

const grantStatus = (g, at) => (g.revoked_at ? 'revoked' : new Date(g.expires_at) <= at ? 'expired' : 'active');

/** Grants for display. Never includes the credential. */
export async function listGrants(companyId) {
  const at = now();
  const { rows } = await query(
    `select g.id, g.agent_id, a.name as agent_name, g.action, g.scope, g.expires_at, g.created_at, g.revoked_at
       from access_grant g join agent a on a.id = g.agent_id
      where g.company_id = $1
      order by g.created_at desc, g.id limit 100`, [companyId]);
  return rows.map((g) => ({
    id: g.id, agent_id: g.agent_id, agent_name: g.agent_name, action: g.action, action_label: actionLabel(g.action),
    scope: g.scope, created_at: g.created_at, expires_at: g.expires_at, revoked_at: g.revoked_at, status: grantStatus(g, at),
  }));
}

/** Owner revokes a grant: it stops working at once and its ciphertext is wiped. */
export async function revokeGrant({ companyId, memberId, grantId }) {
  return tx(async (client) => {
    const { rows: [g] } = await client.query(
      'select id, action, revoked_at from access_grant where id = $1 and company_id = $2 for update', [grantId, companyId]);
    if (!g) throw notFound('No such grant.');
    if (g.revoked_at) throw conflict('already_revoked', 'That grant is already revoked.');
    await client.query(`update access_grant set revoked_at = $2, credential = '' where id = $1`, [g.id, now()]);
    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId, kind: 'grant.revoked',
      details: { grant_id: g.id, action: g.action },
    }, client);
    return { ok: true };
  });
}
