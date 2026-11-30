// Every agent run goes through runAgent, so every run is spend-checked, logged on the way in,
// logged on the way out with model, tokens and cost, and has its tool calls on the record.
import { randomUUID } from 'node:crypto';
import { query } from '../db/pool.js';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { now } from '../clock.js';
import { checkSpend, recordCapHit } from './spend.js';

export const AUTH_MESSAGE =
  'Nightshift could not sign in to Claude. Sign in to Claude Code on this machine: click "Claude" ' +
  'at the top of the page, press Connect and sign in, then press Try again.';

const PLAIN = {
  auth: AUTH_MESSAGE,
  budget: 'The run reached its spend limit before it finished.',
  max_turns: 'The run used all its turns before it finished.',
  invalid_output: "The agent's answer did not have the right shape, so nothing was stored.",
  timeout: 'The run took too long and was stopped.',
  crashed: 'The agent stopped unexpectedly.',
  rate_limit: 'Claude reported a usage limit. Nothing was switched to an API key. Wait a while, then press Try again.',
  plan_limit: 'Your Claude plan hit its usage limit. Nothing was switched to an API key or paid extra usage. Wait for the limit to reset, then press Try again.',
  api_key_refused: 'Claude Code tried to use an API key instead of your Claude plan login, so Nightshift stopped. Sign in to Claude Code with your Claude plan, then press Try again. To bill a key on purpose, set auth.mode to "api_key" in config/nightshift.config.json.',
  sdk: 'Claude Code returned an error.',
  spend_cap: "Today's spend cap is reached. Raise it in Needs You, then press Try again.",
  retired: 'This agent is retired and does not run.',
  archived: 'This company is archived, so nothing runs in it. Restore it to start work again.',
  not_available: 'Applicant review is only part of the High Signal sample, so this task was not run.',
};

const CHIEF_PURPOSES = new Set(['chief_brief', 'chief_chat', 'chief_loadmap']);

/**
 * What every Chief run is told about the company (C.3): its name, what it does, the template
 * (so High Signal wording appears only for High Signal) and whether a worker may search the web.
 * Values the caller already set win.
 */
export function chiefCompanyInput(company) {
  return {
    company_name: company?.name || '',
    company_description: company?.description || '',
    template: company?.template === 'highsignal' ? 'highsignal' : 'blank',
    web_search: company?.web_search === true && config.general_draft?.web_search === true,
  };
}

/**
 * Errors where every further run would hit the same wall. The queue stops and asks instead of
 * failing task after task, and nothing ever falls back to another credential (AGENTS.md).
 */
export const STOP_AND_ASK = Object.freeze(['auth', 'api_key_refused', 'plan_limit', 'rate_limit']);

/** One plain sentence for the owner, by error code. The raw message stays in the item body. */
export function plainError(error) {
  return PLAIN[error?.code] || 'The run failed.';
}

let injectedRunner = null;

/** Tests inject a fake runJob here. Pass null to go back to the real one. */
export function setRunner(fn) {
  injectedRunner = fn;
}

// Loaded lazily so the server starts (and tests run) even before server/agents/runner.js exists.
async function loadRunner() {
  if (injectedRunner) return injectedRunner;
  const mod = await import('../agents/runner.js');
  return mod.runJob;
}

/** True when .env forces test mode on. Then the owner cannot switch it off in the app (K.1). */
export const testModeLocked = () => process.env.NIGHTSHIFT_SIMULATE === '1';

/**
 * Effective test mode (K.1): forced by NIGHTSHIFT_SIMULATE=1 in the environment, or switched on
 * by the owner (company.test_mode). Pass the company row; without one only the env var counts.
 */
export function simulateMode(company) {
  return testModeLocked() || company?.test_mode === true;
}

function failure(runId, code, message, simulated = false) {
  return { ok: false, run_id: runId, simulated, structured: null, text: '', error: { code, message }, usage: null, tool_calls: [], api_key_source: null };
}

/**
 * Test mode and the last connection check, read fresh: the company object a caller hands in can
 * be older than the owner's last switch or check (the ticker keeps one around).
 */
async function readGate(companyId) {
  const { rows: [r] } = await query(
    `select c.test_mode, c.archived_at, s.state from company c left join claude_status s on s.company_id = c.id where c.id = $1`,
    [companyId]);
  return {
    simulate: simulateMode({ test_mode: r?.test_mode === true }),
    state: r?.state || null,
    archived: Boolean(r?.archived_at),
  };
}

// A stored "not connected" can be stale: the owner may have signed in since. Before refusing, run
// one free light check (at most every 15 s, so a busy queue does not hammer Claude Code). The
// connection is per computer (M.5), so the throttle is too.
const RECHECK_MS = 15_000;
let lastRecheck = 0; // Date.now() of the last pre-run recheck
const BLOCKING = new Set(['not_signed_in', 'blocked']);
/** Try again forgets the throttle, so a press right after signing in always re-checks. */
// eslint-disable-next-line no-unused-vars
export function resetRecheckThrottle(companyId) {
  lastRecheck = 0;
}

async function connectionGate(company) {
  let gate = await readGate(company.id);
  if (gate.archived || gate.simulate || !BLOCKING.has(gate.state)) return gate;
  if (Date.now() - lastRecheck < RECHECK_MS) return gate;
  try {
    const { runCheck } = await import('./claude.js');
    await runCheck(company, { depth: 'light' });
    lastRecheck = Date.now();
  } catch (err) {
    // 409 busy: a check is already running; the stored status stands until it ends, unthrottled.
    if (err?.status !== 409) {
      lastRecheck = Date.now();
      console.error('[runs] pre-run check failed:', err?.message);
    }
  }
  gate = await readGate(company.id);
  return gate;
}

/**
 * A real run just showed what the connection is. Store that, so the chip does not stay wrong.
 * Per computer (M.5): every active company gets it; the event goes on the company that ran.
 */
async function noteRunOutcome(companyId, outcome) {
  const { rows: [r] } = await query('select state from claude_status where company_id = $1', [companyId]);
  const prev = r?.state || null;
  let next = null;
  let message = null;
  if (outcome === 'auth' && prev !== 'not_signed_in') {
    next = 'not_signed_in';
    message = 'An agent run could not sign in to Claude. Press Connect and sign in with your Claude account.';
  } else if (outcome === 'api_key_refused' && prev !== 'blocked') {
    next = 'blocked';
    message = 'An agent run found an API key on this computer and did not use it.';
  } else if (outcome === 'ok' && prev !== 'connected') {
    next = 'connected';
    message = 'An agent run just worked on your Claude account.';
  }
  if (!next) return;
  const { writeStatusEverywhere } = await import('./claude.js');
  await writeStatusEverywhere(companyId,
    `insert into claude_status (company_id, state, depth, message, checked_at) values ($1, $2, 'light', $3, $4)
     on conflict (company_id) do update set state = excluded.state, message = excluded.message, checked_at = excluded.checked_at,
       depth = excluded.depth,
       -- A run does not say which account; keep the known one only while it is still connected.
       email = case when excluded.state = 'connected' then claude_status.email end,
       plan = case when excluded.state = 'connected' then claude_status.plan end,
       source = case when excluded.state = 'connected' then claude_status.source end`,
    [next, message, now()]);
  await logEvent({ company_id: companyId, actor_type: 'system', kind: 'claude.checked', subject_type: 'company', subject_id: companyId,
    details: { state: next, depth: 'run', source: null } });
}

function usageColumns(usage) {
  if (!usage || typeof usage !== 'object') return {};
  const int = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    model: typeof usage.model === 'string' ? usage.model : null,
    tokens_in: int(usage.tokens_in),
    tokens_out: int(usage.tokens_out),
    tokens_cache_read: int(usage.tokens_cache_read),
    tokens_cache_write: int(usage.tokens_cache_write),
    cost_usd: num(usage.cost_usd),
  };
}

const short = (s, n = 200) => (typeof s === 'string' ? s.slice(0, n) : '');

/**
 * Runs one agent job.
 * @param {object} p
 *   company, agent       rows from the DB
 *   purpose, rung, input see CONTRACTS 5.2/5.3
 *   subject              { type: 'task'|'brief', id } that the run's events point at
 *   taskId               set for task runs, so a cap hit can park the task as blocked
 *   maxTurns, timeoutMs  optional limits
 *   validate(structured) -> { ok, value, message, stripped_fields?, forbidden_fields? }
 * @returns {Promise<
 *   { status: 'blocked', check } |
 *   { status: 'ok', run_id, result, value } |
 *   { status: 'failed', run_id, result, error }>}
 */
export async function runAgent({ company, agent, purpose, rung, input, subject, taskId = null, maxTurns, timeoutMs, validate }) {
  // A retired agent is kept for history only. Refuse before anything is spent or logged as a run.
  if (agent?.retired === true) {
    const error = { code: 'retired', message: PLAIN.retired };
    return { status: 'failed', run_id: null, result: failure(null, error.code, error.message), error };
  }
  if (CHIEF_PURPOSES.has(purpose)) input = { ...chiefCompanyInput(company), ...input };
  const gate = await connectionGate(company);
  // M.3: an archived company does nothing. Refuse before anything is spent, logged or spawned.
  if (gate.archived) {
    const error = { code: 'archived', message: PLAIN.archived };
    return { status: 'failed', run_id: null, result: failure(null, error.code, error.message), error };
  }
  // K.2: the last check said there is no usable sign-in. Starting Claude Code would only fail the
  // same way (or worse, bill a key), so refuse without spawning. The queue stops and asks on these
  // codes exactly as it does when a run reports them. 'unknown' and 'error' do not block.
  if (!gate.simulate && (gate.state === 'not_signed_in' || gate.state === 'blocked')) {
    const code = gate.state === 'blocked' ? 'api_key_refused' : 'auth';
    const error = { code, message: PLAIN[code] };
    return { status: 'failed', run_id: null, result: failure(null, code, error.message), error };
  }
  const check = await checkSpend(company, agent);
  if (check.blocked) {
    await recordCapHit({ company, agent, check, taskId });
    return { status: 'blocked', check };
  }

  const runId = randomUUID();
  const job = {
    run_id: runId,
    company_id: company.id,
    agent: { id: agent.id, name: agent.name, kind: agent.kind, playbook: agent.playbook, model: agent.model },
    purpose,
    rung,
    input,
    // The worker fakes the run when this is true (K.1). It decides from the job, not from its
    // own environment, so the owner's switch in the app reaches it.
    simulate: gate.simulate,
    max_budget_usd: check.max_budget_usd,
    max_turns: maxTurns,
    timeout_ms: timeoutMs,
  };
  const base = {
    company_id: company.id, actor_type: 'agent', actor_id: agent.id,
    subject_type: subject.type, subject_id: subject.id,
  };

  await query(`update agent set status = 'running' where id = $1`, [agent.id]);
  // Phase 1.9: a general draft by an agent with the owner's own instructions records which version
  // of them it ran with, so the log shows which version wrote which draft.
  const version = purpose === 'general_draft' && typeof input?.instructions === 'string' && input.instructions
    && Number.isInteger(input.instructions_version) ? { instructions_version: input.instructions_version } : {};
  await logEvent({ ...base, kind: 'agent.run.started', details: { run_id: runId, purpose, rung, simulated: gate.simulate, ...version } });

  // Tool events arrive while the run is going. Chain them so they land in the order they happened.
  let toolLog = Promise.resolve();
  let toolEvents = 0;
  const logTool = (t) => {
    const denied = t.decision === 'deny';
    const details = { run_id: runId, tool: short(t.tool, 120), input_summary: short(t.input_summary) };
    if (denied) Object.assign(details, { reason: short(t.reason, 300), red_line: t.red_line === true });
    return logEvent({ ...base, kind: denied ? 'tool.denied' : 'tool.called', details });
  };
  const onEvent = (evt) => {
    if (!evt || evt.type !== 'tool') return;
    toolEvents++;
    toolLog = toolLog.then(() => logTool(evt)).catch((err) => console.error('[runs] tool event not logged:', err.message));
  };

  let result;
  try {
    const runJob = await loadRunner();
    result = await runJob(job, { onEvent });
  } catch (err) {
    // runJob promises not to throw for agent failures, so this is a bug or a missing module.
    console.error('[runs] runner threw:', err?.message);
    result = failure(runId, 'crashed', 'The agent runner stopped unexpectedly.', gate.simulate);
  }
  if (!result || typeof result !== 'object') result = failure(runId, 'crashed', 'The agent runner returned nothing.', gate.simulate);
  await toolLog;
  // Fallback: a runner that only reports tool calls at the end still leaves them on the record.
  if (toolEvents === 0 && Array.isArray(result.tool_calls)) {
    for (const t of result.tool_calls) await logTool(t);
  }

  let error = result.ok ? null : (result.error || { code: 'crashed', message: 'The run failed without a reason.' });
  let value = null;
  const extra = {};
  if (!error && validate) {
    const v = validate(result.structured);
    if (!v.ok) {
      error = { code: 'invalid_output', message: v.message };
    } else {
      value = v.value;
      if (v.stripped_fields?.length) extra.stripped_fields = v.stripped_fields;
      if (v.forbidden_fields?.length) {
        // Same shape as a tool.denied, so the log reads the same way for every red-line catch.
        extra.safety_note = {
          reason: 'The page carried a judgement on the applicant. It was removed before storing.',
          red_line: true,
          fields: v.forbidden_fields,
        };
      }
    }
  } else if (!error) {
    value = result.structured ?? null;
  }
  if (error?.code === 'auth') error = { code: 'auth', message: AUTH_MESSAGE };
  if (error) error = { code: String(error.code || 'crashed'), message: short(String(error.message || ''), 1000) };

  await query(`update agent set status = 'idle' where id = $1`, [agent.id]);
  const usage = usageColumns(result.usage);
  const simulated = result.simulated === true;
  if (!simulated && (error?.code === 'auth' || error?.code === 'api_key_refused' || !error)) {
    try { await noteRunOutcome(company.id, error ? error.code : 'ok'); } catch (err) { console.error('[runs] status not updated:', err.message); }
  }
  if (error) {
    await logEvent({ ...base, ...usage, kind: 'agent.run.failed', details: { run_id: runId, purpose, error, simulated, ...version } });
    return { status: 'failed', run_id: runId, result, error };
  }
  await logEvent({
    ...base, ...usage, kind: 'agent.run.finished',
    details: {
      run_id: runId, purpose,
      num_turns: result.usage?.num_turns ?? null,
      duration_ms: result.usage?.duration_ms ?? null,
      web_searches: result.usage?.web_searches ?? null,
      api_key_source: result.api_key_source ?? null,
      simulated,
      ...version,
      ...extra,
    },
  });
  return { status: 'ok', run_id: runId, result, value };
}
