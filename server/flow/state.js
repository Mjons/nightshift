// The stage is derived from the data every time, never stored, so it cannot drift from reality.
import { query } from '../db/pool.js';
import { config } from '../config.js';
import { seededCompany, getAccount, getCompanyById, openingCompany, getAgents, getOwner } from './company.js';
import { companySpend, totalSpend } from './spend.js';
import { chatPending } from './chat.js';
import { simulateMode } from './runs.js';
import { ACTIVE_STATES } from './brief.js';
import { phase1State } from './phase1-state.js';
import { companyShape } from './company-setup.js';
import { claudeState } from './claude.js';
import { accountState } from './companies.js';
import { googleState } from './google.js';

/**
 * -> { stage, activeBrief } for a company and the request's session (or null).
 * Without a session: `setup` until the owner login exists, then `login` (M.1).
 */
export async function computeStage(companyId, session) {
  if (!session) return { stage: (await getAccount()) ? 'login' : 'setup', activeBrief: null };
  const owner = await getOwner(companyId);
  if (!owner) return { stage: 'setup', activeBrief: null };
  const { chief } = await getAgents(companyId);
  if (!chief?.name) return { stage: 'name_chief', activeBrief: null };
  const { rows: [brief] } = await query(
    `select * from brief where company_id = $1 and state = any($2)
      order by (state in ('drafting', 'draft')) desc, created_at desc limit 1`,
    [companyId, ACTIVE_STATES]);
  if (!brief) return { stage: 'ask', activeBrief: null };
  if (brief.state === 'drafting') return { stage: 'drafting', activeBrief: brief };
  if (brief.state === 'draft') return { stage: 'brief_review', activeBrief: brief };
  const { rows } = await query(
    'select 1 from task where brief_id = $1 and result is not null limit 1', [brief.id]);
  return { stage: rows.length ? 'results' : 'working', activeBrief: brief };
}

export function briefShape(b) {
  if (!b) return null;
  const { id, state, goal, done_looks_like, limits, check_in, access_needed, chief_note, source_answer, created_at, confirmed_at, completed_at } = b;
  return { id, state, goal, done_looks_like, limits, check_in, access_needed, chief_note, source_answer, created_at, confirmed_at, completed_at };
}

const agentShape = (a) => (a ? { id: a.id, name: a.name, status: a.status, model: a.model } : null);

function authInfo(source) {
  // A plan login reports 'oauth'. Anything else that names a source means a key paid for the last run.
  const keyUsed = Boolean(source) && !['oauth', 'none'].includes(source);
  const keyMode = config.auth?.mode === 'api_key';
  let warning = null;
  if (keyUsed || keyMode) {
    warning = 'API key mode is on, so agent runs are billed to that key instead of your Claude plan.';
  } else if (process.env.ANTHROPIC_API_KEY) {
    warning = 'An ANTHROPIC_API_KEY is set on this machine. Nightshift ignores it and uses your Claude plan login.';
  }
  return { api_key_source: source || null, warning };
}

/**
 * Without a session, the company the login page names: the one a sign-in would open (the last
 * one used, else the oldest active), else the seeded row before setup. Nothing private is shown.
 */
async function publicCompany() {
  const account = await getAccount();
  const opening = account ? await openingCompany(account.id) : null;
  return opening || seededCompany();
}

/** Full State for a signed-in owner, or the short form without a session. */
export async function buildState(rawSession) {
  // M.1: the session's company is the current one.
  let company = rawSession ? await getCompanyById(rawSession.company_id) : null;
  const session = company ? rawSession : null;
  if (!company) company = await publicCompany();
  const { stage, activeBrief } = await computeStage(company.id, session);
  const simulate = simulateMode(company);
  if (!session) return { stage, simulate, company: { name: company.name } };

  const cid = company.id;
  const [{ chief, worker }, latest, modules, delivered, inbox, keySource, spend, total, acct] = await Promise.all([
    getAgents(cid),
    query(`select * from brief where company_id = $1 and state <> 'discarded' order by created_at desc limit 1`, [cid]),
    query('select module, status from module_state where company_id = $1', [cid]),
    query(`select 1 from event where company_id = $1 and kind = 'draft.delivered' limit 1`, [cid]),
    query(`select count(*)::int as n from needs_you where company_id = $1 and state = 'open'`, [cid]),
    query(`select details->>'api_key_source' as s from event
            where company_id = $1 and kind = 'agent.run.finished' order by id desc limit 1`, [cid]),
    companySpend(company),
    totalSpend(company),
    accountState(session),
  ]);
  const brief = latest.rows[0] || null;
  // Counts follow the brief the stage follows; a failed draft has no tasks anyway.
  const countsFor = activeBrief?.id || brief?.id || null;
  const { rows: [t] } = await query(
    `select count(*)::int as total,
            count(*) filter (where state = 'queued')::int as queued,
            count(*) filter (where state = 'running')::int as running,
            count(*) filter (where state = 'needs_you')::int as needs_you,
            count(*) filter (where state = 'done')::int as done,
            count(*) filter (where state = 'failed')::int as failed,
            count(*) filter (where state = 'blocked')::int as blocked
       from task where brief_id = $1`, [countsFor]);
  const mod = Object.fromEntries(modules.rows.map((m) => [m.module, m.status]));
  const unlocked = (m) => (mod[m] === 'unlocked' ? 'unlocked' : 'locked');

  const base = {
    stage,
    simulate,
    me: { id: session.member_id, name: session.member_name },
    company: companyShape(company),
    chief: agentShape(chief),
    worker: agentShape(worker),
    modules: { ...mod, briefs: unlocked('briefs'), needs_you: unlocked('needs_you') },
    show_load_map_card: delivered.rows.length > 0,
    brief: briefShape(brief),
    tasks: t,
    inbox_open: inbox.rows[0].n,
    chat_pending: chatPending(cid),
    spend: { ...spend, ...total },
    auth: authInfo(keySource.rows[0]?.s),
    claude: await claudeState(company),
    // M.6: the owner login and the other companies, so the avatar can show a dot.
    account: acct.account,
    companies: acct.companies,
    // Phase 1.7: null unless Google is set up on this computer and this is not the High Signal sample.
    google: await googleState(company),
  };
  // Phase 1 slices (day, offer, Load Map, agents, Keyring, score, boss) and every module's status.
  return { ...base, ...(await phase1State(company, session, base)) };
}
