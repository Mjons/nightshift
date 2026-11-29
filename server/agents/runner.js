// Runs one agent job in its own child process (worker.js) and always comes back with a full
// RunResult (CONTRACTS 5.1, 5.4). It never throws for agent failures: a crash, a hang or a bad
// answer all become { ok: false, error: { code, message } } so the server can log and move on.
//
// Why a child process: the agent's Claude Code subprocess, its MCP tools and any SDK bug live
// and die with the child. A timeout kills the child and everything under it, and the child never
// sees the Nightshift database credentials.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { filterActions } from './actions.js';
import { effectiveRung, ACTIONS } from './rungs.js';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.js');
const DEFAULT_TIMEOUT_MS = 240_000;
// After asking the worker to stop, how long it gets to stop its own Claude Code subprocess
// before it is killed outright.
const STOP_GRACE_MS = 2_000;

/**
 * Variables the worker must never see. The worker removes SAMPLE_DATABASE_URL itself for Claude Code.
 * KEYRING_KEY and SAMPLE_STATUS_URL are the Keyring's: only the server performs actions (decision 23),
 * so an agent process has no use for the key that unlocks grants or the status-only login.
 * The Google client id and secret are the server's for the same reason.
 */
export const PARENT_ONLY_ENV = Object.freeze([
  'DATABASE_URL', 'ADMIN_DATABASE_URL', 'SESSION_SECRET', 'KEYRING_KEY', 'SAMPLE_STATUS_URL',
  // Phase 1.7: the Google OAuth client is the server's alone. No agent ever reaches Google.
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET',
]);

/** K.1: a job's own `simulate` wins; without it (old callers, tests) the environment decides. */
export function simulatedFor(job, env = process.env) {
  if (job && typeof job.simulate === 'boolean') return job.simulate;
  return env.NIGHTSHIFT_SIMULATE === '1';
}

/**
 * The worker's environment: a copy of ours minus the Nightshift database and session secrets.
 * They are set to '' rather than left out, because the worker imports server/env.js (through
 * db/pool.js), and loadEnv() fills in any variable that is undefined from .env. An empty string
 * counts as set, so the secrets stay out, and env('DATABASE_URL') in the child fails loudly.
 */
export function childEnv(source = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    // Windows env names are case-insensitive, so compare upper-cased.
    if (PARENT_ONLY_ENV.includes(k.toUpperCase())) continue;
    out[k] = v;
  }
  for (const k of PARENT_ONLY_ENV) out[k] = '';
  return out;
}

// Every code in CONTRACTS 5.4. api_key_refused and plan_limit must pass through as they are:
// the queue stops and asks on them instead of failing the task.
const ERROR_CODES = new Set([
  'auth', 'api_key_refused', 'plan_limit', 'rate_limit', 'budget', 'max_turns', 'invalid_output', 'timeout', 'crashed', 'sdk',
]);

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function str(v, max = 500) {
  if (typeof v !== 'string') return '';
  return v.length > max ? v.slice(0, max) : v;
}

/** Strip anything that looks like a URL with credentials or a connection string. */
export function redact(s) {
  return String(s ?? '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]*/gi, '[address hidden]')
    .replace(/\b(password|passwd|pwd|secret|token|api[_-]?key)\s*[=:]\s*\S+/gi, '$1=[hidden]');
}

export function normalizeToolEvent(e = {}) {
  return {
    tool: str(e.tool, 120) || 'unknown',
    decision: e.decision === 'allow' ? 'allow' : 'deny',
    reason: str(e.reason, 300),
    red_line: e.red_line === true,
    input_summary: str(e.input_summary, 200),
  };
}

/**
 * The action requests a result may carry: checked again here against the job (its own
 * applicant, a rung and purpose that allow the action, once each), and only on a good result.
 */
export function actionsFor(list, job, ok) {
  if (!ok || !job) return [];
  const rung = effectiveRung(job);
  return filterActions(list, job, {
    rungAllows: (a) => !!ACTIONS[a] && ACTIONS[a].rungs.includes(rung) && ACTIONS[a].purposes.includes(job.purpose),
  });
}

/** Coerce whatever came back into the exact RunResult shape, every field present. */
export function normalizeResult(raw, { run_id, simulated, seenTools = [], job = null } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const u = r.usage && typeof r.usage === 'object' ? r.usage : {};
  let error = null;
  if (r.error) {
    const code = ERROR_CODES.has(r.error.code) ? r.error.code : 'sdk';
    error = { code, message: redact(str(r.error.message, 1000)) || 'The agent run failed.' };
  }
  const ok = r.ok === true && !error && r.structured != null;
  if (!ok && !error) error = { code: 'invalid_output', message: 'The agent finished without a usable answer.' };
  const tools = Array.isArray(r.tool_calls) ? r.tool_calls : seenTools;
  return {
    ok,
    run_id,
    simulated: r.simulated === true || simulated === true,
    structured: ok ? r.structured : null,
    text: typeof r.text === 'string' ? r.text.slice(0, 20_000) : '',
    error,
    usage: {
      model: typeof u.model === 'string' ? u.model : null,
      tokens_in: num(u.tokens_in),
      tokens_out: num(u.tokens_out),
      tokens_cache_read: num(u.tokens_cache_read),
      tokens_cache_write: num(u.tokens_cache_write),
      cost_usd: num(u.cost_usd),
      web_searches: num(u.web_searches),
      num_turns: num(u.num_turns),
      duration_ms: num(u.duration_ms),
    },
    tool_calls: tools.map(normalizeToolEvent),
    actions: actionsFor(r.actions, job, ok),
    api_key_source: typeof r.api_key_source === 'string' ? r.api_key_source : null,
  };
}

/**
 * @param {object} job  CONTRACTS 5.2
 * @param {{ onEvent?: (evt: object) => void }} [opts]
 * @returns {Promise<object>} RunResult
 */
export async function runJob(job, { onEvent } = {}) {
  const started = Date.now();
  const j = { ...(job || {}) };
  if (!j.run_id) j.run_id = randomUUID();
  const run_id = j.run_id;
  // K.1: the job says whether this run is faked. Old callers and tests that send no field fall
  // back to the environment variable. A connection check is always real.
  const simulated = j.purpose === 'claude_check' ? false : simulatedFor(j);
  const timeoutMs = Number.isFinite(j.timeout_ms) && j.timeout_ms > 0 ? j.timeout_ms : DEFAULT_TIMEOUT_MS;
  const seenTools = [];

  const emit = (evt) => {
    if (typeof onEvent !== 'function') return;
    try {
      onEvent(evt);
    } catch {
      // A broken listener must not break the run.
    }
  };

  return new Promise((resolve) => {
    let done = false;
    let child;
    let stderrTail = '';
    let killTimer;

    const fail = (code, message) => normalizeResult(
      { ok: false, error: { code, message }, simulated, usage: { duration_ms: Date.now() - started } },
      { run_id, simulated, seenTools, job: j },
    );

    const stopChild = () => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      // Ask first so the worker can abort its Claude Code subprocess cleanly, then make sure.
      try { if (child.connected) child.send({ type: 'abort' }); } catch { /* already gone */ }
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
      }, STOP_GRACE_MS);
      killTimer.unref?.();
    };

    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
      stopChild();
    };

    const timer = setTimeout(() => {
      finish(fail('timeout', `The agent did not finish within ${Math.round(timeoutMs / 1000)} seconds and was stopped.`));
    }, timeoutMs);

    try {
      child = fork(WORKER, [], {
        env: childEnv(process.env),
        // stdout is not used; stderr is kept (tail only) to explain crashes.
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        execPath: process.execPath,
        windowsHide: true,
      });
    } catch (err) {
      finish(fail('crashed', `Could not start the agent process: ${redact(err && err.message)}`));
      return;
    }

    child.stderr?.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-4000);
      if (process.env.NIGHTSHIFT_DEBUG_AGENTS === '1') process.stderr.write(redact(d.toString()));
    });

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'started') {
        emit({ type: 'started' });
      } else if (msg.type === 'tool') {
        const evt = normalizeToolEvent(msg);
        seenTools.push(evt);
        if (!done) emit({ type: 'tool', ...evt });
      } else if (msg.type === 'action') {
        // Live notice that the agent asked for something. Only a request: the RunResult's
        // `actions` is what the server acts on, and only for a good result.
        const [a] = actionsFor([{ action: msg.action, params: msg.params }], j, true);
        if (a && !done) emit({ type: 'action', action: a.action, params: a.params });
      } else if (msg.type === 'env_probe' && process.env.NIGHTSHIFT_TEST_ENV_PROBE === '1') {
        emit({ type: 'env_probe', present: msg.present });
      } else if (msg.type === 'result') {
        finish(normalizeResult(msg.result, { run_id, simulated, seenTools, job: j }));
      }
    });

    child.on('error', (err) => {
      finish(fail('crashed', `The agent process failed: ${redact(err && err.message)}`));
    });

    child.on('exit', (code, signal) => {
      clearTimeout(killTimer);
      if (done) return;
      const lastLine = redact(stderrTail.trim().split(/\r?\n/).pop() || '').slice(0, 300);
      finish(fail('crashed', `The agent process stopped without an answer (${signal || `exit code ${code}`}).`
        + (lastLine ? ` Last output: ${lastLine}` : '')));
    });

    try {
      child.send({ type: 'job', job: j });
    } catch (err) {
      finish(fail('crashed', `Could not hand the job to the agent process: ${redact(err && err.message)}`));
    }
  });
}
