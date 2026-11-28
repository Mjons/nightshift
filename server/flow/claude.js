// The Claude connection in the app (CONTRACTS K.1 to K.4): the test-mode switch, connection checks
// and their stored status, and opening Claude Code's sign-in.
//
// Why: the Claude login lives in Claude Code on the owner's computer. Before this, it was invisible
// until a run failed, and test mode was a line in .env.
//
// Nightshift never handles the password or the OAuth token. Checks run in a forked worker like any
// agent run; sign-in happens in Claude Code's own window, in the owner's browser.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { query } from '../db/pool.js';
import { ROOT } from '../env.js';
import { now } from '../clock.js';
import { logEvent, bus } from '../events/log.js';
import { HttpError } from '../routes/http.js';
import { simulateMode, testModeLocked } from './runs.js';
import { activeCompanies, getAccount, openingCompany } from './company.js';
import { track } from './background.js';
import { redact } from '../agents/runner.js';
import { sdkEnv } from '../agents/worker.js';
import { LIGHT_TIMEOUT_MS, FULL_TIMEOUT_MS } from '../agents/claude-check.js';

const STATES = new Set(['connected', 'not_signed_in', 'blocked', 'unknown', 'error']);
// The runner's own limit sits a little above the check's, so the check normally reports its
// timeout in plain words and the runner's kill is only the backstop.
const RUNNER_MARGIN_MS = 5_000;

// ---------------------------------------------------------------------------------------------
// Secrets never get stored: every text that reaches claude_status or the log goes through here.

/** Strip URLs, key=value secrets and anything shaped like a token. */
export function scrub(text, max = 300) {
  if (typeof text !== 'string') return null;
  const out = redact(text)
    .replace(/\bsk-ant-[A-Za-z0-9_-]+/g, '[hidden]')
    .replace(/\b(?:Bearer\s+)?[A-Za-z0-9_\-.]{40,}\b/g, '[hidden]')
    .trim();
  return out ? out.slice(0, max) : null;
}

// ---------------------------------------------------------------------------------------------
// Test mode (K.1)

/** POST /api/claude/test-mode. 409 locked when .env forces test mode on. */
export async function setTestMode({ companyId, memberId, on }) {
  if (testModeLocked()) {
    throw new HttpError(409, 'locked', 'Test mode is set in .env (NIGHTSHIFT_SIMULATE=1). Remove that line and restart to switch it here.');
  }
  await query('update company set test_mode = $2 where id = $1', [companyId, on]);
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'settings.test_mode', subject_type: 'company', subject_id: companyId, details: { on },
  });
}

// ---------------------------------------------------------------------------------------------
// Checks (K.2)

let injectedCheckRunner = null;

/** Tests inject a fake runJob for checks here. Pass null to go back to the real runner. */
export function setCheckRunner(fn) {
  injectedCheckRunner = fn;
}

async function loadCheckRunner() {
  if (injectedCheckRunner) return injectedCheckRunner;
  const mod = await import('../agents/runner.js');
  return mod.runJob;
}

// The Claude connection is per computer (M.5): one check at a time for all companies, and every
// active company shows "checking" while it runs.
let running = null; // { companyId, depth } while a check runs

/** True while a check runs. The connection is per computer, so the company does not matter. */
// eslint-disable-next-line no-unused-vars
export function checkRunning(companyId) {
  return running !== null;
}

// Pages refetch State on any event kind for their company. A check is not an event of its own
// until it ends, so this tells open pages to refetch and see "checking" without writing to the log.
function announce(companyId) {
  activeCompanies()
    .then((rows) => rows.map((r) => r.id))
    .catch(() => [companyId])
    .then((ids) => {
      if (!ids.includes(companyId)) ids.push(companyId);
      for (const id of ids) bus.emit('event', { company_id: id, kind: 'claude.checking' });
    });
}

/**
 * Stores one connection status for every active company (M.5), plus `companyId` itself.
 * `sql` is an upsert with $1 = company id; `params` fill $2 onwards.
 */
export async function writeStatusEverywhere(companyId, sql, params) {
  const ids = (await activeCompanies()).map((c) => c.id);
  if (companyId && !ids.includes(companyId)) ids.push(companyId);
  for (const id of ids) await query(sql, [id, ...params]);
}

/** A RunResult from the runner -> the status to store. */
export function statusFromResult(result, depth) {
  const s = result && result.ok === true && result.structured && typeof result.structured === 'object' ? result.structured : null;
  if (s && STATES.has(s.state)) {
    return {
      state: s.state,
      email: scrub(s.email, 200),
      plan: scrub(s.plan, 40),
      source: scrub(s.source, 60),
      message: scrub(s.message, 400),
      cost_usd: depth === 'full' ? Number(s.cost_usd) || 0 : 0,
      answered: s.answered === true,
      usage: result.usage || null,
    };
  }
  const code = result?.error?.code;
  const message = code === 'timeout'
    ? `Claude Code did not answer within ${Math.round((depth === 'full' ? FULL_TIMEOUT_MS : LIGHT_TIMEOUT_MS) / 1000)} seconds. Check your internet connection, then try again.`
    : 'The check could not start Claude Code. Try again; if it keeps failing, run npm run doctor.';
  return { state: 'error', email: null, plan: null, source: null, message, cost_usd: 0, answered: false, usage: result?.usage || null };
}

/**
 * Runs one check and stores it. One at a time per company: a second one gets 409 busy.
 * @param {object} company  row (id needed)
 * @param {{ depth?: 'light'|'full', memberId?: string|null }} opts  memberId null = the server itself
 */
export async function runCheck(company, { depth = 'light', memberId = null } = {}) {
  const d = depth === 'full' ? 'full' : 'light';
  if (running) throw new HttpError(409, 'busy', 'A check is already running. Wait a moment.');
  running = { companyId: company.id, depth: d };
  announce(company.id);
  try {
    const limit = d === 'full' ? FULL_TIMEOUT_MS : LIGHT_TIMEOUT_MS;
    const job = {
      run_id: randomUUID(), company_id: company.id, purpose: 'claude_check', depth: d,
      // A check is always real: it is how the owner finds out whether real runs would work.
      simulate: false,
      timeout_ms: limit + RUNNER_MARGIN_MS,
      check_timeout_ms: limit,
    };
    let result = null;
    try {
      const runJob = await loadCheckRunner();
      result = await runJob(job, {});
    } catch (err) {
      console.error('[claude] check runner failed:', scrub(String(err?.message || err), 200));
    }
    const status = statusFromResult(result, d);
    const checkedAt = now();
    // Per computer (M.5): the same status for every active company. The event (and a full
    // check's cost) goes only on the company that ran it, so the cost is counted once.
    await writeStatusEverywhere(company.id,
      `insert into claude_status (company_id, state, email, plan, source, depth, message, checked_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (company_id) do update set state = excluded.state, email = excluded.email, plan = excluded.plan,
         source = excluded.source, depth = excluded.depth, message = excluded.message, checked_at = excluded.checked_at`,
      [status.state, status.email, status.plan, status.source, d, status.message, checkedAt]);
    const details = { state: status.state, depth: d, source: status.source };
    if (d === 'full') details.cost_usd = status.cost_usd;
    const u = status.usage || {};
    const int = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : null);
    await logEvent({
      company_id: company.id, actor_type: memberId ? 'member' : 'system', actor_id: memberId,
      kind: 'claude.checked', subject_type: 'company', subject_id: company.id, details,
      // A full check spends plan credit: it goes on the record like a run's, so it counts toward the cap.
      ...(d === 'full' && status.cost_usd > 0 ? {
        model: typeof u.model === 'string' ? u.model : null,
        tokens_in: int(u.tokens_in), tokens_out: int(u.tokens_out),
        tokens_cache_read: int(u.tokens_cache_read), tokens_cache_write: int(u.tokens_cache_write),
        cost_usd: status.cost_usd,
      } : {}),
    });
    return { ...statusRow({ ...status, depth: d, checked_at: checkedAt }), cost_usd: status.cost_usd, answered: status.answered };
  } finally {
    running = null;
    announce(company.id);
  }
}

function statusRow(r) {
  return {
    state: r.state, email: r.email ?? null, plan: r.plan ?? null, source: r.source ?? null,
    depth: r.depth ?? null, message: r.message ?? null,
    checked_at: r.checked_at ? new Date(r.checked_at).toISOString() : null,
  };
}

export async function getStatus(companyId) {
  const { rows: [r] } = await query('select * from claude_status where company_id = $1', [companyId]);
  return r ? statusRow(r) : null;
}

/** State `claude` (K.4). */
export async function claudeState(company) {
  const row = await getStatus(company.id);
  const testMode = simulateMode(company);
  let state = row?.state || 'unknown';
  if (checkRunning(company.id)) state = 'checking';
  if (testMode) state = 'test_mode';
  // The panel shows what the last full check cost; it is on that check's event.
  let cost_usd = null;
  if (row?.depth === 'full') {
    const { rows: [e] } = await query(
      `select cost_usd from event where company_id = $1 and kind = 'claude.checked' order by id desc limit 1`, [company.id]);
    if (e && e.cost_usd != null) cost_usd = Number(e.cost_usd);
  }
  return {
    state,
    email: row?.email ?? null,
    plan: row?.plan ?? null,
    source: row?.source ?? null,
    checked_at: row?.checked_at ?? null,
    message: row?.message ?? null,
    depth: row?.depth ?? null,
    cost_usd,
    test_mode: testMode,
    test_mode_locked: testModeLocked(),
  };
}

/**
 * The company a server-side check runs for (start-up): the last one used if active and not in
 * test mode, else the oldest active company not in test mode. -> row or null (nothing to check:
 * not set up yet, or every company is in test mode).
 */
async function checkCompany() {
  const account = await getAccount();
  if (!account) return null;
  const opening = await openingCompany(account.id);
  if (opening && !simulateMode(opening)) return opening;
  return (await activeCompanies()).find((c) => !simulateMode(c)) || null;
}

/**
 * The light check on server start: once for the computer (M.5), in the background, never
 * blocking listen, skipped in test mode. Returns the tracked promise so tests and shutdown can
 * wait for it.
 */
export function startupCheck() {
  return track((async () => {
    if (testModeLocked()) return;
    let company;
    try {
      company = await checkCompany();
    } catch {
      return; // not set up yet: nothing to check against
    }
    if (!company) return;
    try {
      await runCheck(company, { depth: 'light' });
    } catch (err) {
      console.error('[claude] start-up check failed:', scrub(String(err?.message || err), 200));
    }
  })(), 'claude-check');
}

// ---------------------------------------------------------------------------------------------
// Connect (K.3)

export const CONNECT_STEPS = Object.freeze([
  'Type /login and press Enter.',
  'Choose your Claude account (Claude Pro or Max), not Anthropic Console.',
  'Finish signing in in the browser window that opens.',
  'Back in Claude Code, type /exit.',
  'Then press Check again here.',
]);

/**
 * Where Claude Code is: the copy bundled with the Agent SDK for this platform, else `claude` on PATH.
 * -> absolute path, or null.
 */
export function findClaudeBinary({ platform = process.platform, arch = process.arch, root = ROOT, pathEnv } = {}) {
  const win = platform === 'win32';
  const exe = win ? 'claude.exe' : 'claude';
  const pkgs = [`claude-agent-sdk-${platform}-${arch}`];
  if (platform === 'linux') pkgs.push(`claude-agent-sdk-${platform}-${arch}-musl`);
  for (const pkg of pkgs) {
    const p = path.join(root, 'node_modules', '@anthropic-ai', pkg, exe);
    if (isFile(p)) return p;
  }
  const PATH = pathEnv ?? (win ? (process.env.Path || process.env.PATH) : process.env.PATH) ?? '';
  const names = win ? ['claude.exe', 'claude.cmd'] : ['claude'];
  for (const dir of PATH.split(win ? ';' : ':')) {
    if (!dir) continue;
    for (const n of names) {
      const p = (win ? path.win32 : path).join(dir, n);
      if (isFile(p)) return p;
    }
  }
  return null;
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Claude Code's environment for the sign-in window: no database URLs, secrets or API keys. */
function signInEnv() {
  const e = sdkEnv(process.env);
  delete e.CLAUDE_AGENT_SDK_CLIENT_APP;
  return e;
}

/**
 * The fixed Windows launch (K.3): cmd.exe /c start "Claude sign-in" "<path>".
 *
 * `start` reads its first quoted argument as the window title. Without a title, a quoted program
 * path would itself become the title and nothing would run, so the title is always given.
 *
 * Node normally quotes each argument with the C runtime rules ("\"Claude sign-in\""), and cmd.exe
 * does not read those rules: it would see the backslashes and break. windowsVerbatimArguments
 * makes Node join the arguments with spaces as they are, so cmd.exe sees exactly
 *   cmd.exe /c start "Claude sign-in" "C:\path with spaces\claude.exe"
 * After /c, cmd.exe keeps the quotes because the command does not start with a quote.
 * Quotes and & | < > ^ inside the quoted path are literal for cmd.exe; % is not (cmd expands
 * %VAR% even inside quotes), and " cannot be quoted at all, so a path with either is refused.
 * The path comes from our own lookup, never from a request.
 */
export function windowsLaunchSpec(binaryPath) {
  if (/["%\r\n]/.test(binaryPath)) return null;
  const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
  return {
    file: path.win32.join(systemRoot, 'System32', 'cmd.exe'),
    args: ['/c', 'start', '"Claude sign-in"', `"${binaryPath}"`],
    options: {
      shell: false,
      windowsVerbatimArguments: true,
      detached: true,
      windowsHide: false,
      stdio: 'ignore',
      // Claude Code may ask whether it trusts the folder it starts in. The home folder keeps the
      // Nightshift project (and its .env) out of that question.
      cwd: os.homedir(),
      env: signInEnv(),
    },
  };
}

/** The real launcher: resolves true once the process started, false if it could not. */
function defaultLauncher(file, args, options) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, options);
    } catch {
      resolve(false);
      return;
    }
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
    child.once('error', () => resolve(false));
  });
}

let injectedLauncher = null;

/** Tests inject a launcher so nothing is spawned. Pass null to go back to the real one. */
export function setLauncher(fn) {
  injectedLauncher = fn;
}

/**
 * POST /api/claude/connect. Opens Claude Code in a new console on Windows; elsewhere returns the
 * command for the owner to run. -> { opened, command, steps }
 */
export async function connectClaude({ companyId, memberId, platform = process.platform, arch = process.arch, root = ROOT, pathEnv } = {}) {
  const binary = findClaudeBinary({ platform, arch, root, pathEnv });
  const command = binary ? `"${binary}"` : 'claude';
  let opened = false;
  if (platform === 'win32' && binary) {
    const spec = windowsLaunchSpec(binary);
    if (spec) {
      const launch = injectedLauncher || defaultLauncher;
      try {
        opened = (await launch(spec.file, spec.args, spec.options)) === true;
      } catch {
        opened = false;
      }
    }
  }
  const first = opened
    ? 'A Claude Code window opened.'
    : binary
      ? 'Open a terminal and run the command below to start Claude Code.'
      : 'Claude Code was not found. Install it (npm install in the Nightshift folder brings it), or run claude in a terminal if you have it.';
  const steps = [first, ...CONNECT_STEPS];
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'claude.connect_opened', subject_type: 'company', subject_id: companyId, details: { opened },
  });
  return { opened, found: Boolean(binary), command, steps };
}
