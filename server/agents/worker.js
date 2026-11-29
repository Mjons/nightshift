// The agent child process. runner.js forks this file, sends one job over IPC, and gets back
// { type: 'started' }, { type: 'tool', ... } events and exactly one { type: 'result' }.
//
// Real runs use the Claude Agent SDK with the options from CONTRACTS 5.6 and P1.3. Simulate runs
// (test mode: job.simulate, or NIGHTSHIFT_SIMULATE=1 for jobs without the field) skip the SDK but use the same gate, policy, DB handlers and action
// handler. Whatever happens, this process sends a result before it exits.
// At copilot and up an applicant reviewer may also send { type: 'action', action, params } when
// it ASKS for an outward action. The server performs it later; this process never does.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decide, summarizeInput } from './gate.js';
import {
  policyFor, toolsFor, effectiveRung, SHADOW_DISALLOWED_TOOLS, WORKER_RUNGS, ACTIONS,
} from './rungs.js';
import { schemaFor, validate, normalizeApplicantPage, normalizeLoadMapDraft } from './schemas.js';
import { buildPrompts } from './prompts.js';
import { makeMarkReviewedHandler, filterActions } from './actions.js';

export { effectiveRung };

const DEFAULT_BUDGET_USD = 1.5;
const DEFAULT_TURNS = { chief_brief: 4, chief_chat: 4, chief_loadmap: 4, applicant_review: 14, general_draft: 12 };
const PURPOSES = new Set(['chief_brief', 'chief_chat', 'chief_loadmap', 'applicant_review', 'general_draft']);

/** K.1: the job's `simulate` wins; the env var is only the fallback for jobs without the field. */
export function simulatedFor(job, env = process.env) {
  if (job && typeof job.simulate === 'boolean') return job.simulate;
  return env.NIGHTSHIFT_SIMULATE === '1';
}

// Never passed to Claude Code. The runner already removed all but the first from this process.
const SDK_ENV_DROP = new Set([
  'SAMPLE_DATABASE_URL', 'DATABASE_URL', 'ADMIN_DATABASE_URL', 'SESSION_SECRET', 'KEYRING_KEY', 'SAMPLE_STATUS_URL',
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
  // Would point Claude Code at another server, past the plan login.
  'ANTHROPIC_BASE_URL',
]);

// SDKAssistantMessageError values that mean the login or account is the problem.
const AUTH_ERRORS = new Set([
  'authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'verification_required',
  'billing_error', 'cloud_credential_error',
]);

export const AUTH_MESSAGE = 'Claude Code is not signed in on this computer, or the sign-in cannot be used. '
  + 'Open the Claude Code panel in VS Code and sign in, or run "claude" in a terminal and type /login. Then press Try again.';

// Credentials that would make Claude Code bill something other than the Claude plan login.
// AGENTS.md: never switch to an API key on our own. These only pass through when the owner
// has set auth.mode to "api_key" in config/nightshift.config.json.
const KEY_ENV = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);
const isKeyEnv = (K) => KEY_ENV.has(K) || K.startsWith('CLAUDE_CODE_USE_');

/** apiKeySource values that mean "an API key", as opposed to the plan login ('oauth') or nothing ('none'). */
export function isApiKeySource(source) {
  return typeof source === 'string' && source !== '' && source !== 'oauth' && source !== 'none';
}

/**
 * Claude Code's environment: ours minus every database URL and secret, any PG* variable and,
 * unless the owner switched API key mode on, every API key style credential.
 */
export function sdkEnv(source = process.env, { allowApiKey = false } = {}) {
  const out = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    const K = k.toUpperCase();
    if (SDK_ENV_DROP.has(K) || K.startsWith('PG')) continue;
    if (!allowApiKey && isKeyEnv(K)) continue;
    out[k] = v;
  }
  out.CLAUDE_AGENT_SDK_CLIENT_APP = 'nightshift/0.0.1';
  return out;
}

function positive(n, fallback) {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * The PreToolUse hook. Calls the gate, reports the call, counts web searches. Any exception in
 * here becomes a deny (fail closed); onFailure: 'block' covers the case where the hook itself
 * cannot run.
 */
export function makeGateHook({ policy, onTool, decisions = new Map() }) {
  const denyOut = (reason) => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });
  return async function gateHook(input, toolUseID) {
    try {
      if (input && input.hook_event_name && input.hook_event_name !== 'PreToolUse') return {};
      const tool_name = input?.tool_name;
      const tool_input = input?.tool_input;
      const d = decide({ tool_name, tool_input, policy });
      if (d.decision === 'allow' && tool_name === 'WebSearch') policy.web_searches += 1;
      const id = toolUseID || input?.tool_use_id;
      if (id) decisions.set(id, d.decision);
      try {
        onTool({
          tool: typeof tool_name === 'string' ? tool_name : String(tool_name),
          decision: d.decision,
          reason: d.reason,
          red_line: d.red_line,
          input_summary: summarizeInput(tool_name, tool_input),
        });
      } catch {
        // Reporting failed. The decision still stands.
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: d.decision === 'allow' ? 'allow' : 'deny',
          permissionDecisionReason: d.reason,
        },
      };
    } catch {
      return denyOut('The safety check failed, so this call was refused.');
    }
  };
}

/**
 * Pure: the SDK options for a job (CONTRACTS 5.6, P1.3). deps:
 *   hook, systemPrompt, env, buildMcpServer({ withActions }) (applicant_review only),
 *   abortController, stderr, allowApiKey
 * Every rung: dontAsk + exact allowlist + deny rules + the PreToolUse gate. Never
 * bypassPermissions, never canUseTool. The tool lists come from rungs.toolsFor(), the same
 * table the gate's policy is built from.
 */
export function buildSdkOptions(job, deps) {
  const rung = effectiveRung(job);
  const input = job.input || {};
  const opts = {
    model: job.agent?.model || undefined,
    systemPrompt: deps.systemPrompt,
    permissionMode: 'dontAsk',
    hooks: { PreToolUse: [{ hooks: [deps.hook], onFailure: 'block' }] },
    strictMcpConfig: true,
    settingSources: [],
    persistSession: false,
    outputFormat: { type: 'json_schema', schema: schemaFor(job.purpose) },
    maxBudgetUsd: positive(job.max_budget_usd, DEFAULT_BUDGET_USD),
    maxTurns: Math.floor(positive(job.max_turns, DEFAULT_TURNS[job.purpose] || 4)),
    env: sdkEnv(deps.env || process.env, { allowApiKey: deps.allowApiKey === true }),
    stderr: deps.stderr,
    abortController: deps.abortController,
  };

  const t = toolsFor(rung, job);
  if (WORKER_RUNGS.includes(rung) && t.builtins.length) {
    const out = {
      ...opts,
      cwd: input.sample_dir,
      tools: [...t.builtins],
      allowedTools: [...t.allowed],
      disallowedTools: [...SHADOW_DISALLOWED_TOOLS],
    };
    // Only the applicant reviewer has a server. The action tool exists on it only at copilot and
    // up; at Shadow it is not built at all, which is stronger than any deny rule.
    if (t.mcp.length || t.actions.length) {
      out.mcpServers = { highsignal: deps.buildMcpServer({ withActions: t.actions.length > 0 }) };
    }
    return out;
  }

  // Rung 'none': no MCP servers, and no built-in tools except WebSearch for Chief's chat when
  // web search is on (toolsFor decides). The cwd is a neutral folder so nothing in the project
  // can end up in Chief's context.
  return {
    ...opts,
    cwd: os.tmpdir(),
    tools: [...t.builtins],
    allowedTools: [...t.allowed],
    disallowedTools: [...SHADOW_DISALLOWED_TOOLS],
  };
}

/** Pull a JSON object out of free text: a ```json block, or the outermost {...}. */
export function parseJsonFromText(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a !== -1 && b > a) candidates.push(text.slice(a, b + 1));
  candidates.push(text);
  for (const c of candidates) {
    try {
      const v = JSON.parse(c.trim());
      if (v && typeof v === 'object' && !Array.isArray(v)) return v;
    } catch { /* try the next */ }
  }
  return null;
}

/** Validate a candidate answer for the job. Returns { ok, value, errors }. */
export function checkAnswer(job, candidate) {
  let c = candidate;
  if (job.purpose === 'applicant_review') {
    c = normalizeApplicantPage(c);
  }
  if (job.purpose === 'chief_loadmap') {
    c = normalizeLoadMapDraft(c, job.input?.existing);
  }
  const v = validate(job.purpose, c);
  if (v.ok && job.purpose === 'applicant_review' && v.value.applicant_id !== job.input?.applicant_id) {
    return { ok: false, value: null, errors: ['applicant_id does not match the applicant that was asked for'] };
  }
  return v;
}

function zeroUsage() {
  return {
    model: null, tokens_in: 0, tokens_out: 0, tokens_cache_read: 0, tokens_cache_write: 0,
    cost_usd: 0, web_searches: 0, num_turns: 0, duration_ms: 0,
  };
}

/** Sum modelUsage across models (CONTRACTS 5.6 "Result handling"). */
export function usageFromResult(msg, fallbackModel) {
  const u = zeroUsage();
  const mu = msg && msg.modelUsage && typeof msg.modelUsage === 'object' ? msg.modelUsage : {};
  let topModel = null;
  let topOut = -1;
  for (const [model, m] of Object.entries(mu)) {
    if (!m || typeof m !== 'object') continue;
    u.tokens_in += Number(m.inputTokens) || 0;
    u.tokens_out += Number(m.outputTokens) || 0;
    u.tokens_cache_read += Number(m.cacheReadInputTokens) || 0;
    u.tokens_cache_write += Number(m.cacheCreationInputTokens) || 0;
    u.web_searches += Number(m.webSearchRequests) || 0;
    const out = Number(m.outputTokens) || 0;
    if (out > topOut) { topOut = out; topModel = model; }
  }
  u.model = topModel || fallbackModel || null;
  u.cost_usd = Number(msg?.total_cost_usd) || 0;
  u.num_turns = Number(msg?.num_turns) || 0;
  u.duration_ms = Number(msg?.duration_ms) || 0;
  return u;
}

function looksLikeAuth(text) {
  return /not logged in|log ?in|login|sign ?in|authenticat|oauth|credential|unauthori[sz]ed|\b401\b|invalid api key|api key/i.test(String(text || ''));
}

/**
 * Map what the SDK stream produced to { ok, structured, text, error, usage }.
 * @param {object} s  { job, result, assistantError, authError, thrown, aborted, initModel, stderrTail, policy }
 */
export function mapOutcome(s) {
  const { job, result } = s;
  const usage = usageFromResult(result, s.initModel || job.agent?.model);
  // modelUsage is the real count. Fall back to what the gate allowed when it is missing.
  if (!usage.web_searches && s.policy && Number.isFinite(s.policy.web_searches)) usage.web_searches = s.policy.web_searches;
  const text = typeof result?.result === 'string' ? result.result : '';
  const fail = (code, message) => ({ ok: false, structured: null, text, error: { code, message }, usage });

  // These two are checked before "aborted" because we abort the run ourselves when they happen.
  if (s.keyRefused) {
    return fail('api_key_refused', `Claude Code tried to use an API key (${s.keyRefused}) instead of the Claude plan login. Nightshift stopped the run before it sent anything.`);
  }
  if (s.planLimit) {
    const when = s.planLimit.resetsAt ? ` It resets around ${new Date(s.planLimit.resetsAt * 1000).toISOString()}.` : '';
    return fail('plan_limit', (s.planLimit.overage
      ? 'The Claude plan limit is used up and the account moved to paid extra usage. Nightshift stopped the run.'
      : 'The Claude plan hit its usage limit.') + when);
  }
  if (s.aborted) return fail('timeout', 'The run was stopped before it finished.');

  const authHint = AUTH_ERRORS.has(s.assistantError) || s.authError;
  if (authHint) {
    return fail('auth', s.assistantError === 'billing_error' || s.assistantError === 'account_on_hold'
      ? 'The Claude plan login cannot run agents right now (billing or account issue). Check your Claude account, then press Try again.'
      : AUTH_MESSAGE);
  }
  if (s.assistantError === 'rate_limit') return fail('rate_limit', 'Claude usage limit reached for now. Try again later.');

  if (!result) {
    const why = s.thrown ? String(s.thrown.message || s.thrown) : 'The agent stopped without a result.';
    if (looksLikeAuth(why) || looksLikeAuth(s.stderrTail)) return fail('auth', AUTH_MESSAGE);
    if (/rate.?limit|usage limit|\b429\b/i.test(why)) return fail('rate_limit', 'Claude usage limit reached for now. Try again later.');
    return fail('sdk', `The agent engine failed: ${why.slice(0, 400)}`);
  }

  switch (result.subtype) {
    case 'success': {
      if (result.is_error) {
        if (looksLikeAuth(text)) return fail('auth', AUTH_MESSAGE);
        if (/rate.?limit|usage limit|\b429\b/i.test(text)) return fail('rate_limit', 'Claude usage limit reached for now. Try again later.');
        return fail('sdk', `The agent hit an error: ${text.slice(0, 400) || 'no details'}`);
      }
      let errors = [];
      if (result.structured_output !== undefined && result.structured_output !== null) {
        const v = checkAnswer(job, result.structured_output);
        if (v.ok) return { ok: true, structured: v.value, text, error: null, usage };
        errors = v.errors;
      }
      const parsed = parseJsonFromText(text);
      if (parsed) {
        const v = checkAnswer(job, parsed);
        if (v.ok) return { ok: true, structured: v.value, text, error: null, usage };
        if (!errors.length) errors = v.errors;
      }
      return fail('invalid_output', `The answer did not match the required format: ${(errors.length ? errors : ['no structured answer']).slice(0, 5).join('; ')}`);
    }
    case 'error_max_budget_usd':
      return fail('budget', 'The run reached its spending limit before finishing.');
    case 'error_max_turns':
      return fail('max_turns', 'The run used all its turns before finishing.');
    case 'error_max_structured_output_retries':
      return fail('invalid_output', 'The agent could not produce an answer in the required format.');
    default: {
      const errs = Array.isArray(result.errors) ? result.errors.join('; ') : '';
      if (looksLikeAuth(errs)) return fail('auth', AUTH_MESSAGE);
      return fail('sdk', `The agent engine stopped: ${(errs || result.subtype || 'unknown error').slice(0, 400)}`);
    }
  }
}

/** Add SDK permission denials the hook did not already record as denied. */
export function mergeDenials(denials, decisions, policy, onTool) {
  for (const d of Array.isArray(denials) ? denials : []) {
    if (!d || typeof d !== 'object') continue;
    if (d.tool_use_id && decisions.get(d.tool_use_id) === 'deny') continue;
    const g = decide({ tool_name: d.tool_name, tool_input: d.tool_input, policy });
    onTool({
      tool: typeof d.tool_name === 'string' ? d.tool_name : 'unknown',
      decision: 'deny',
      reason: d.tool_use_id && decisions.get(d.tool_use_id) === 'allow'
        ? 'Refused by the engine\'s permission rules after the gate allowed it.'
        : g.decision === 'deny' ? g.reason : 'Refused by the engine\'s permission rules.',
      red_line: g.red_line,
      input_summary: summarizeInput(d.tool_name, d.tool_input),
    });
  }
}

async function runReal(job, ctx) {
  const { policy, onTool, abortController, requestAction } = ctx;
  if (WORKER_RUNGS.includes(policy.rung) && !policy.cwd) {
    // Without it Claude Code would start in this process's folder (the Nightshift project).
    return {
      ok: false, structured: null, text: '', usage: zeroUsage(), api_key_source: null,
      error: { code: 'sdk', message: 'The folder this agent may read is not set. sample_dir must be an absolute path.' },
    };
  }
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const { buildHighsignalServer } = await import('./tools-db.js');
  // Only the owner turns these on, in config. Default: plan login only, no paid extra usage.
  const { config } = await import('../config.js');
  const allowApiKey = config.auth?.mode === 'api_key';
  const allowOverage = config.auth?.allow_overage === true;
  const { systemPrompt, prompt } = buildPrompts(job);
  let stderrTail = '';
  const decisions = new Map();
  const hook = makeGateHook({ policy, onTool, decisions });
  const options = buildSdkOptions(job, {
    policy,
    hook,
    systemPrompt,
    env: process.env,
    allowApiKey,
    abortController,
    buildMcpServer: ({ withActions } = {}) => buildHighsignalServer(sdk, {
      requestMarkReviewed: withActions ? requestAction : null,
    }),
    stderr: (d) => { stderrTail = (stderrTail + String(d)).slice(-4000); },
  });

  const state = {
    job, result: null, assistantError: null, authError: null, thrown: null, aborted: false, initModel: null, policy,
    keyRefused: null, planLimit: null,
  };
  let apiKeySource = null;
  let q;
  try {
    q = sdk.query({ prompt, options });
    for await (const msg of q) {
      if (!msg || typeof msg !== 'object') continue;
      if (msg.type === 'system' && msg.subtype === 'init') {
        apiKeySource = msg.apiKeySource ?? null;
        state.initModel = msg.model || null;
        // The init message arrives before the first model request. If Claude Code picked up an
        // API key anyway (for example a Console login on this machine), stop here and ask.
        if (!allowApiKey && isApiKeySource(apiKeySource)) {
          state.keyRefused = apiKeySource;
          abortController.abort();
          break;
        }
      } else if (msg.type === 'rate_limit_event' && msg.rate_limit_info) {
        // Plan limit reached, or the account slid into paid extra usage: stop and ask.
        const info = msg.rate_limit_info;
        const overage = info.isUsingOverage === true || info.overageInUse === true || info.rateLimitType === 'overage';
        if (info.status === 'rejected' || (overage && !allowOverage)) {
          state.planLimit = { resetsAt: Number(info.resetsAt) || null, type: info.rateLimitType || null, overage: overage && info.status !== 'rejected' };
          abortController.abort();
          break;
        }
      } else if (msg.type === 'assistant' && msg.error) {
        state.assistantError = msg.error;
      } else if (msg.type === 'auth_status' && msg.error) {
        state.authError = msg.error;
      } else if (msg.type === 'result') {
        state.result = msg;
      }
    }
  } catch (err) {
    state.thrown = err;
  } finally {
    try { q?.close?.(); } catch { /* already closed */ }
  }
  state.aborted = abortController.signal.aborted;
  state.stderrTail = stderrTail;
  if (state.result) mergeDenials(state.result.permission_denials, decisions, policy, onTool);
  const out = mapOutcome(state);
  return { ...out, api_key_source: apiKeySource };
}

async function runSim(job, ctx) {
  const { runSimulated } = await import('./simulate.js');
  const t0 = Date.now();
  const r = await runSimulated(job, {
    policy: ctx.policy, onTool: ctx.onTool, signal: ctx.abortController.signal, requestAction: ctx.requestAction,
  });
  const usage = { ...zeroUsage(), model: 'simulated', num_turns: r.num_turns || 0, duration_ms: Date.now() - t0 };
  if (r.error) return { ok: false, structured: null, text: r.text || '', error: r.error, usage, api_key_source: null };
  const v = checkAnswer(job, r.structured);
  if (!v.ok) {
    return { ok: false, structured: null, text: r.text || '', error: { code: 'invalid_output', message: v.errors.slice(0, 5).join('; ') }, usage, api_key_source: null };
  }
  return { ok: true, structured: v.value, text: r.text || '', error: null, usage, api_key_source: null };
}

/**
 * Run one job in this process. Never throws. `send` receives the IPC messages.
 * Exported so tests can drive it without a fork.
 */
export async function executeJob(job, send, { abortController = new AbortController() } = {}) {
  // A connection check is not an agent run: no gate, no policy, no tools, never simulated.
  if (job && job.purpose === 'claude_check') return executeCheck(job, send, { abortController });
  const t0 = Date.now();
  const simulated = simulatedFor(job);
  const toolCalls = [];
  const actions = [];
  const onTool = (evt) => {
    toolCalls.push(evt);
    try { send({ type: 'tool', ...evt }); } catch { /* parent gone */ }
  };
  let out;
  let rung = 'none';
  try {
    if (!job || typeof job !== 'object' || !PURPOSES.has(job.purpose)) {
      throw Object.assign(new Error(`Unknown purpose ${String(job && job.purpose)}.`), { code: 'sdk' });
    }
    try { send({ type: 'started' }); } catch { /* parent gone */ }
    rung = effectiveRung(job);
    const policy = policyFor(rung, job, { realpath: (p) => fs.realpathSync.native(p) });
    // The action handler exists only when the rung allows the action. It records the request
    // for this result and tells the parent; it never performs anything.
    const requestAction = policy.action_tools.includes(ACTIONS.mark_reviewed.tool)
      ? makeMarkReviewedHandler({ applicantId: policy.applicant_id, record: (a) => actions.push(a), send })
      : null;
    const ctx = { policy, onTool, abortController, requestAction };
    out = simulated ? await runSim(job, ctx) : await runReal(job, ctx);
  } catch (err) {
    out = {
      ok: false, structured: null, text: '',
      error: { code: err && err.code === 'sdk' ? 'sdk' : 'crashed', message: String((err && err.message) || err).slice(0, 400) },
      usage: zeroUsage(), api_key_source: null,
    };
  }
  const usage = { ...zeroUsage(), ...(out.usage || {}) };
  if (!usage.duration_ms) usage.duration_ms = Date.now() - t0;
  return {
    ok: out.ok === true,
    run_id: job && job.run_id,
    simulated,
    structured: out.ok ? out.structured : null,
    text: out.text || '',
    error: out.ok ? null : out.error,
    usage,
    tool_calls: toolCalls,
    // Requests only count when the page they belong to came back. A failed run asks for nothing.
    actions: out.ok === true ? filterActions(actions, job, { rungAllows: (a) => ACTIONS[a]?.rungs.includes(rung) && ACTIONS[a]?.purposes.includes(job.purpose) }) : [],
    api_key_source: simulated ? null : (out.api_key_source ?? null),
  };
}

/**
 * K.2: a connection check, in this forked process like any run, with the same environment
 * filtering and API key refusal (claude-check.js). Returns a RunResult whose `structured` is
 * { state, email, plan, source, message, answered }.
 */
async function executeCheck(job, send, { abortController }) {
  const t0 = Date.now();
  let out;
  try {
    try { send({ type: 'started' }); } catch { /* parent gone */ }
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const { config } = await import('../config.js');
    const { runClaudeCheck } = await import('./claude-check.js');
    const allowApiKey = config.auth?.mode === 'api_key';
    out = await runClaudeCheck(job, {
      sdk, env: sdkEnv(process.env, { allowApiKey }), allowApiKey, signal: abortController.signal,
    });
  } catch (err) {
    out = {
      ok: false, structured: null, usage: zeroUsage(), api_key_source: null,
      error: { code: 'crashed', message: String((err && err.message) || err).slice(0, 400) },
    };
  }
  const usage = { ...zeroUsage(), ...(out.usage || {}) };
  if (!usage.duration_ms) usage.duration_ms = Date.now() - t0;
  return {
    ok: out.ok === true, run_id: job.run_id, simulated: false,
    structured: out.ok ? out.structured : null, text: '', error: out.ok ? null : out.error,
    usage, tool_calls: [], actions: [], api_key_source: out.api_key_source ?? null,
  };
}

// ---- Process entry point (only when forked by the runner) ----

function isMain() {
  if (!process.argv[1]) return false;
  const a = path.resolve(process.argv[1]);
  const b = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMain() && typeof process.send === 'function') {
  const abortController = new AbortController();
  let sent = false;
  let started = false;

  const sendResult = async (result) => {
    if (sent) return;
    sent = true;
    try {
      const { closeDb } = await import('./tools-db.js');
      await closeDb();
    } catch { /* nothing to close */ }
    try {
      process.send({ type: 'result', result }, () => process.exit(0));
    } catch {
      process.exit(1);
    }
    // If the parent never reads it, do not hang around.
    setTimeout(() => process.exit(0), 5000).unref();
  };

  const crash = (err) => {
    sendResult({
      ok: false, run_id: null, simulated: false, structured: null, text: '',
      error: { code: 'crashed', message: `The agent process hit an unexpected error: ${String((err && err.message) || err).slice(0, 300)}` },
      usage: zeroUsage(), tool_calls: [], actions: [], api_key_source: null,
    });
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);

  // Parent gone: stop the agent and leave.
  process.on('disconnect', () => {
    abortController.abort();
    setTimeout(() => process.exit(0), 3000).unref();
  });

  process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'abort') {
      abortController.abort();
      // The SDK gets a moment to stop Claude Code; the runner kills us if this is not enough.
      setTimeout(() => process.exit(0), 1500).unref();
      return;
    }
    if (msg.type !== 'job' || started) return;
    started = true;
    const job = msg.job;
    executeJob(job, (m) => process.send(m), { abortController })
      .then((r) => {
        // Test hook: report which secrets this process and Claude Code would see, AFTER the run,
        // so it also covers anything server/env.js loaded from .env on import. Booleans only.
        if (process.env.NIGHTSHIFT_TEST_ENV_PROBE === '1') {
          const present = {};
          for (const k of ['DATABASE_URL', 'ADMIN_DATABASE_URL', 'SESSION_SECRET', 'SAMPLE_DATABASE_URL']) present[k] = !!process.env[k];
          const sdk = sdkEnv(process.env);
          present.SDK_SAMPLE_DATABASE_URL = 'SAMPLE_DATABASE_URL' in sdk;
          present.SDK_DATABASE_URL = 'DATABASE_URL' in sdk;
          try { process.send({ type: 'env_probe', present }); } catch { /* parent gone */ }
        }
        return sendResult({ ...r, run_id: job && job.run_id });
      })
      .catch(crash);
  });
}
