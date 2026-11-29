// The Claude connection check (CONTRACTS K.2). It runs inside the forked worker process like an
// agent run, so Claude Code gets the same filtered environment and an API key is refused the same
// way. The SDK is passed in, so tests drive every outcome with a fake and nothing is spawned.
//
// Light: start a query exactly like a real run, read the account (and the init message if it comes),
// then close before any model request. Free.
// Full: the doctor's tiny Haiku call ("Reply with the single word: ready") plus the account. Costs a
// fraction of a cent of plan credit, reported.
//
// Never stores or returns tokens: email and plan name only. Messages are fixed plain sentences, plus
// at most a short reason that has gone through redact().
import os from 'node:os';
import { redact } from './runner.js';

export const CHECK_MODEL = 'claude-haiku-5-5';
export const CHECK_PROMPT = 'Reply with the single word: ready';
export const LIGHT_TIMEOUT_MS = 30_000;
export const FULL_TIMEOUT_MS = 60_000;

// Token sources Claude Code reports for a Claude plan sign-in (its /login, a setup token, or a
// token handed over by a host). Anything else that names a source is treated as key style.
const PLAN_TOKEN_SOURCES = new Set([
  'claude.ai', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CCR_OAUTH_TOKEN_FILE',
]);

// SDKAssistantMessageError values that mean the sign-in is the problem (same list as worker.js).
const AUTH_ERRORS = new Set([
  'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required',
  'billing_error', 'cloud_credential_error',
]);

export const MESSAGES = Object.freeze({
  connected: 'Claude Code is signed in with your Claude plan.',
  connected_full: 'Claude answered a test question using your Claude plan.',
  not_signed_in: 'Claude Code is not signed in on this computer. Press Connect and sign in with your Claude account.',
  token_no_email: 'Claude Code has a sign-in token but did not say which account it belongs to. Run a full check to be sure.',
  blocked: 'Claude Code offered an API key instead of your Claude plan sign-in, so Nightshift did not use it and nothing was billed. '
    + 'Remove the key (for example ANTHROPIC_API_KEY, or a Console login in Claude Code), sign in with your Claude account, then check again.',
  provider: 'Claude Code is set up to use another provider instead of your Claude plan, so Nightshift did not use it. '
    + 'Sign in with your Claude account, then check again.',
  answered_unknown: 'Claude answered, but Claude Code did not say which sign-in it used.',
  timeout: 'Claude Code did not answer in time. Check your internet connection, then try again.',
  plan_limit: 'Claude Code is signed in, but your Claude plan hit its usage limit. Nothing was switched to an API key.',
  no_answer: 'Claude Code is signed in, but the test question got no answer.',
  failed: 'The check could not reach Claude Code.',
});

/** apiKeySource values that mean an API key (same rule as worker.isApiKeySource). */
export function isKeySource(source) {
  return typeof source === 'string' && source !== '' && source !== 'oauth' && source !== 'none';
}

const short = (v, n = 120) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);

/**
 * What Claude Code would bill, from the init message's apiKeySource and the account info:
 *   { source: 'oauth' | 'none' | <key source>, key: bool, why?: 'provider' }
 * 'oauth' stands for any Claude plan sign-in, so the stored source reads the same for light and full.
 */
export function credentialFrom({ initSource, account }) {
  const a = account && typeof account === 'object' ? account : {};
  for (const s of [initSource, a.apiKeySource]) {
    if (isKeySource(s)) return { source: short(s, 60), key: true };
  }
  if (a.apiProvider && a.apiProvider !== 'firstParty') return { source: short(a.apiProvider, 60), key: true, why: 'provider' };
  const token = typeof a.tokenSource === 'string' ? a.tokenSource : '';
  if (token && token !== 'none') {
    if (PLAN_TOKEN_SOURCES.has(token)) return { source: 'oauth', key: false };
    // An env token like ANTHROPIC_AUTH_TOKEN or an apiKeyHelper bills something other than the plan.
    return { source: short(token, 60), key: true };
  }
  if (initSource === 'oauth') return { source: 'oauth', key: false };
  // Newer Claude Code versions leave tokenSource out of the account answer. A plan name
  // (subscriptionType) only comes with a Claude plan sign-in, and key sources were refused above.
  if (!token && short(a.subscriptionType)) return { source: 'oauth', key: false };
  return { source: 'none', key: false };
}

function looksLikeAuth(text) {
  return /not logged in|log ?in|login|sign ?in|authenticat|oauth|credential|unauthori[sz]ed|\b401\b|invalid api key/i.test(String(text || ''));
}

/**
 * Pure mapping from what the check saw to a status (K.2).
 * facts: { depth, allowApiKey, keyRefused, initSource, account, accountError, timedOut, cancelled,
 *          result, assistantError, authError, planLimit, thrown }
 * -> { state, email, plan, source, message, answered, cost_usd }
 */
export function mapCheck(f) {
  const depth = f.depth === 'full' ? 'full' : 'light';
  const cred = credentialFrom({ initSource: f.initSource, account: f.account });
  const email = short(f.account?.email, 200);
  const plan = short(f.account?.subscriptionType, 40);
  const cost = Number(f.result?.total_cost_usd) || 0;
  const out = (state, message, extra = {}) => ({
    state, email: state === 'connected' || state === 'unknown' ? email : null, plan: state === 'connected' || state === 'unknown' ? plan : null,
    source: cred.source, message, answered: false, cost_usd: depth === 'full' ? cost : 0, ...extra,
  });

  // A key is refused before anything else: nothing may be billed to it (AGENTS.md section 3).
  if (f.keyRefused || (cred.key && !f.allowApiKey)) {
    return out('blocked', cred.why === 'provider' ? MESSAGES.provider : MESSAGES.blocked,
      { source: short(f.keyRefused, 60) || cred.source });
  }
  if (f.timedOut) return out('error', MESSAGES.timeout);
  if (f.cancelled) return out('error', 'The check was stopped before it finished.');
  // No account answer at all means Claude Code did not start properly. That is not proof of a
  // missing sign-in, so it must not block runs, unless the error itself says so.
  if (!f.account) {
    const e = f.accountError || f.thrown;
    const why = e ? redact(String(e.message || e)).slice(0, 200) : '';
    if (why && looksLikeAuth(why)) return out('not_signed_in', MESSAGES.not_signed_in);
    return out('error', `${MESSAGES.failed} ${why}`.trim());
  }

  if (depth === 'light') {
    if (cred.source === 'none') return out('not_signed_in', MESSAGES.not_signed_in);
    if (cred.key) return out('connected', 'Claude Code is signed in with an API key, and API key mode is on.');
    if (cred.source === 'oauth' && email) return out('connected', MESSAGES.connected);
    // A plan token with no account email (a setup token, for example): do not block runs on a
    // guess. 'unknown' lets the next run or a full check tell.
    return out('unknown', MESSAGES.token_no_email);
  }

  // Full check.
  if (f.planLimit) return out('error', MESSAGES.plan_limit);
  const r = f.result;
  const answered = !!r && r.subtype === 'success' && !r.is_error;
  if (answered) {
    if (cred.source === 'oauth' || (cred.key && f.allowApiKey)) {
      return out('connected', cred.key ? 'Claude answered using an API key, and API key mode is on.' : MESSAGES.connected_full, { answered: true });
    }
    return out('unknown', MESSAGES.answered_unknown, { answered: true });
  }
  const why = f.assistantError || f.authError
    || (r && (r.result || (Array.isArray(r.errors) ? r.errors.join('; ') : '')))
    || (f.thrown && (f.thrown.message || String(f.thrown)))
    || '';
  if (AUTH_ERRORS.has(f.assistantError) || f.authError || cred.source === 'none' || looksLikeAuth(why)) {
    return out('not_signed_in', MESSAGES.not_signed_in);
  }
  if (f.assistantError === 'rate_limit' || /rate.?limit|usage limit|\b429\b/i.test(String(why))) return out('error', MESSAGES.plan_limit);
  const reason = redact(String(why)).slice(0, 200);
  return out('error', reason ? `${MESSAGES.no_answer} ${reason}` : MESSAGES.no_answer);
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * Run one check. Never throws.
 * @param {object} job   { depth: 'light'|'full', timeout_ms? }
 * @param {object} deps  { sdk: { query }, env, allowApiKey, signal?, timeoutMs? }
 * @returns {Promise<{ ok, structured, error, usage, api_key_source }>}
 */
export async function runClaudeCheck(job, deps) {
  const depth = job?.depth === 'full' ? 'full' : 'light';
  const allowApiKey = deps.allowApiKey === true;
  const limit = deps.timeoutMs
    ?? (Number.isFinite(job?.check_timeout_ms) && job.check_timeout_ms > 0 ? job.check_timeout_ms : null)
    ?? (depth === 'full' ? FULL_TIMEOUT_MS : LIGHT_TIMEOUT_MS);
  const t0 = Date.now();
  const facts = { depth, allowApiKey };
  const ac = new AbortController();
  const onOuterAbort = () => { facts.cancelled = true; ac.abort(); };
  deps.signal?.addEventListener?.('abort', onOuterAbort);

  // The prompt is a stream that stays silent until we decide. A light check never lets it speak,
  // so Claude Code starts, answers the account question, and is closed before any model request.
  // A full check releases one user message only after the account shows no key.
  const gate = deferred();
  let sendPrompt = false;
  async function* prompt() {
    await gate.promise;
    if (sendPrompt && !ac.signal.aborted) {
      yield {
        type: 'user', session_id: '', parent_tool_use_id: null,
        message: { role: 'user', content: CHECK_PROMPT },
      };
    }
  }

  // Resolves when the stream says stop: key refused at init, a result, the end, or an error.
  const stop = deferred();
  const timeout = deferred();
  // Not unref'd: while the check waits, this timer is what guarantees it ends.
  const timer = setTimeout(() => { facts.timedOut = true; timeout.resolve(); ac.abort(); }, limit);
  ac.signal.addEventListener('abort', () => stop.resolve('aborted'));

  let q;
  try {
    q = deps.sdk.query({
      prompt: prompt(),
      options: {
        // Same settings as a real run with no tools (worker.buildSdkOptions, rung none), so the
        // check sees the credential a real run would.
        ...(depth === 'full' ? { model: CHECK_MODEL, maxTurns: 1 } : {}),
        tools: [],
        allowedTools: [],
        settingSources: [],
        persistSession: false,
        permissionMode: 'dontAsk',
        strictMcpConfig: true,
        cwd: os.tmpdir(),
        env: deps.env,
        abortController: ac,
        stderr: () => {},
      },
    });
  } catch (err) {
    facts.thrown = err;
    facts.accountError = err;
  }

  const consume = q ? (async () => {
    try {
      for await (const msg of q) {
        if (!msg || typeof msg !== 'object') continue;
        if (msg.type === 'system' && msg.subtype === 'init') {
          facts.initSource = msg.apiKeySource ?? null;
          // Init comes before the first model request. A key here is refused on the spot.
          if (!allowApiKey && isKeySource(facts.initSource)) {
            facts.keyRefused = facts.initSource;
            ac.abort();
            break;
          }
        } else if (msg.type === 'rate_limit_event' && msg.rate_limit_info) {
          const info = msg.rate_limit_info;
          const overage = info.isUsingOverage === true || info.overageInUse === true || info.rateLimitType === 'overage';
          if (info.status === 'rejected' || overage) {
            facts.planLimit = true;
            ac.abort();
            break;
          }
        } else if (msg.type === 'assistant' && msg.error) {
          facts.assistantError = msg.error;
        } else if (msg.type === 'auth_status' && msg.error) {
          facts.authError = typeof msg.error === 'string' ? msg.error : 'auth';
        } else if (msg.type === 'result') {
          facts.result = msg;
          break;
        }
      }
    } catch (err) {
      if (!ac.signal.aborted) facts.thrown = err;
    } finally {
      stop.resolve('end');
    }
  })() : Promise.resolve();

  try {
    if (q) {
      // The account comes from Claude Code's start-up answer: no model request is needed for it.
      const acct = await Promise.race([
        Promise.resolve().then(() => q.accountInfo()).then((a) => ({ a }), (e) => ({ e })),
        stop.promise.then(() => null),
        timeout.promise.then(() => null),
      ]);
      if (acct?.a) facts.account = acct.a;
      else if (acct?.e && !ac.signal.aborted) facts.accountError = acct.e;

      const cred = credentialFrom({ initSource: facts.initSource, account: facts.account });
      const mayAsk = depth === 'full' && !facts.keyRefused && !facts.timedOut && !facts.accountError
        && !ac.signal.aborted && cred.source !== 'none' && (!cred.key || allowApiKey);
      if (mayAsk) {
        sendPrompt = true;
        gate.resolve();
        await Promise.race([stop.promise, timeout.promise]);
      }
    }
  } finally {
    clearTimeout(timer);
    deps.signal?.removeEventListener?.('abort', onOuterAbort);
    // Let the silent prompt end, then stop Claude Code. close() ends the process even mid-turn.
    gate.resolve();
    try { q?.close?.(); } catch { /* already closed */ }
    let grace;
    await Promise.race([consume, new Promise((r) => { grace = setTimeout(r, 2000); })]);
    clearTimeout(grace);
  }

  const structured = mapCheck(facts);
  const r = facts.result;
  const usage = {
    model: depth === 'full' && r ? CHECK_MODEL : null,
    tokens_in: 0, tokens_out: 0, tokens_cache_read: 0, tokens_cache_write: 0,
    cost_usd: structured.cost_usd, web_searches: 0, num_turns: Number(r?.num_turns) || 0, duration_ms: Date.now() - t0,
  };
  if (r && r.modelUsage && typeof r.modelUsage === 'object') {
    for (const m of Object.values(r.modelUsage)) {
      usage.tokens_in += Number(m?.inputTokens) || 0;
      usage.tokens_out += Number(m?.outputTokens) || 0;
      usage.tokens_cache_read += Number(m?.cacheReadInputTokens) || 0;
      usage.tokens_cache_write += Number(m?.cacheCreationInputTokens) || 0;
    }
  }
  return { ok: true, structured, error: null, usage, api_key_source: facts.initSource ?? null };
}
