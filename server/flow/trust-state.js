// The Trust and Keyring slice of State: the grants list (only once Keyring is unlocked) and how
// many outward actions are waiting for access.
import { query } from '../db/pool.js';
import { keyringUnlocked, listGrants } from './keyring.js';

export async function trustState(company, session, base) {
  const [unlocked, blocked] = await Promise.all([
    keyringUnlocked(company.id),
    query(`select count(*)::int as n from pending_action where company_id = $1 and state = 'blocked'`, [company.id]),
  ]);
  const keyring = unlocked
    ? { grants: (await listGrants(company.id)).map(({ id, agent_name, action_label, scope, expires_at, status }) => ({ id, agent_name, action_label, scope, expires_at, status })) }
    : null;
  return { keyring, actions_blocked: blocked.rows[0].n };
}
