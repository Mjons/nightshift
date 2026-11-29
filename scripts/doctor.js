// npm run doctor: a short checklist of what Nightshift needs on this machine.
// Prints OK / WARN / MISSING / FAIL lines and exits 1 if anything required is missing or failing.
// It never prints secrets: no connection strings, no key values.
//
//   node scripts/doctor.js             full check, including one tiny real agent call
//   node scripts/doctor.js --no-agent  skip the agent call
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT } from '../server/env.js'; // loads .env (never overrides what is already set)

const args = new Set(process.argv.slice(2));
const lines = [];
let failed = false;

function line(status, label, detail = '') {
  if (status === 'FAIL' || status === 'MISSING') failed = true;
  const text = `${status.padEnd(7)} ${label}${detail ? `: ${detail}` : ''}`;
  lines.push(text);
  console.log(text);
}

function redact(s) {
  return String(s ?? '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]*/gi, '[address hidden]')
    .replace(/\b(password|secret|token|api[_-]?key)\s*[=:]\s*\S+/gi, '$1=[hidden]')
    .slice(0, 300);
}

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000} s`)), ms); }),
  ]);
}

/** Run a fixed command and return its first line of output, or null. */
function versionOf(cmd) {
  const win = process.platform === 'win32';
  let r;
  if (cmd === 'npm' && win) {
    // npm is npm.cmd on Windows, and recent Node refuses to spawn .cmd files without a shell.
    // The command string is a constant with no user input, so the shell is safe here.
    r = spawnSync('npm.cmd --version', { shell: true, encoding: 'utf8', timeout: 20_000, windowsHide: true });
  } else {
    r = spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  }
  if (r.error || r.status !== 0) return null;
  return (r.stdout || '').trim().split(/\r?\n/)[0] || null;
}

function checkOs() {
  const type = os.type();
  const release = os.release();
  let version = '';
  try { version = os.version(); } catch { /* older Node */ }
  if (process.platform === 'win32') {
    const build = Number(release.split('.')[2]);
    const win11 = Number.isFinite(build) && build >= 22000;
    line(win11 ? 'OK' : 'WARN', 'Operating system', `${version || type} (build ${release})${win11 ? ', Windows 11' : ', not Windows 11. Nightshift targets Windows 11.'}`);
  } else {
    line('OK', 'Operating system', `${type} ${release}${version ? ` (${version})` : ''}. Not Windows, fine for development.`);
  }
}

function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 20) line('OK', 'Node.js', process.versions.node);
  else line('FAIL', 'Node.js', `${process.versions.node}. Nightshift needs Node 20 or newer.`);
}

function checkNpm() {
  const v = versionOf('npm');
  if (v) line('OK', 'npm', v);
  else line('MISSING', 'npm', 'not found. It comes with Node.js; reinstall Node from nodejs.org.');
}

function checkGit() {
  const v = versionOf('git');
  if (v) line('OK', 'git', v.replace(/^git version\s*/, ''));
  else line('WARN', 'git', 'not found. Not needed to run Nightshift, only to update it.');
}

async function checkPg() {
  let mod;
  try {
    mod = await import(new URL('./lib/pg-bin.js', import.meta.url).href);
  } catch (err) {
    line('WARN', 'PostgreSQL', `could not load the Postgres finder (scripts/lib/pg-bin.js): ${redact(err.code || err.message)}`);
    return;
  }
  try {
    const found = await mod.findPgBin();
    line('OK', 'PostgreSQL', `${found.version || 'version unknown'} in ${found.binDir}`);
  } catch (err) {
    line('MISSING', 'PostgreSQL', `${redact(err.message)} Install PostgreSQL 16 or 17 from postgresql.org.`);
  }
}

async function checkEnvAndDb() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) {
    line('WARN', '.env', 'not there yet. Run npm start, it sets up the database.');
    return;
  }
  line('OK', '.env', 'present');
  if (!process.env.DATABASE_URL) {
    line('FAIL', 'Database', '.env has no DATABASE_URL. Run npm start to set it up again.');
    return;
  }
  let db;
  try {
    db = await import('../server/db/pool.js');
    await withTimeout(db.query('select 1'), 3000, 'The database');
    line('OK', 'Database', 'answers');
  } catch (err) {
    line('FAIL', 'Database', `${redact(err.code ? `${err.code} ${err.message}` : err.message)}. Run npm start (it starts the database), then try again.`);
  } finally {
    // Do not wait on a pool stuck connecting; the process exits at the end anyway.
    db?.closePools().catch(() => {});
  }
}

function checkApiKey() {
  const set = !!process.env.ANTHROPIC_API_KEY;
  if (!set) {
    line('OK', 'ANTHROPIC_API_KEY', 'not set. Agents use the Claude plan login.');
    return true;
  }
  if (apiKeyMode()) {
    line('WARN', 'ANTHROPIC_API_KEY', 'is set and API key mode is on in config (auth.mode). Agent runs bill that key, not your Claude plan.');
    return true;
  }
  line('FAIL', 'ANTHROPIC_API_KEY', 'is set. Nightshift ignores it and only uses your Claude plan login, but Phase 0 expects it unset. '
    + 'Remove it from your environment (and .env). To bill a key on purpose, set auth.mode to "api_key" in config/nightshift.config.json.');
  return false;
}

/** Only the owner turns API key mode on, in config/nightshift.config.json. */
function apiKeyMode() {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'nightshift.config.json'), 'utf8'));
    return cfg.auth?.mode === 'api_key';
  } catch {
    return false;
  }
}

function checkSimulate() {
  if (process.env.NIGHTSHIFT_SIMULATE === '1') {
    line('WARN', 'Simulate mode', 'ON (NIGHTSHIFT_SIMULATE=1). Agent runs are fake and cost nothing. Turn it off in .env for real runs.');
  }
}

const SIGN_IN = 'Sign in to Claude Code on this computer: open the Claude Code panel in VS Code and sign in, '
  + 'or run "claude" in a terminal and type /login. Then run npm run doctor again.';

async function checkClaudeLogin(keyOk) {
  if (args.has('--no-agent')) {
    line('WARN', 'Claude login', 'not checked (--no-agent).');
    return;
  }
  if (!keyOk) {
    line('WARN', 'Claude login', 'not checked until the API key above is removed.');
    return;
  }
  const keyMode = apiKeyMode();
  // In simulate mode the app does not need the login yet, so a failure is a warning.
  const bad = process.env.NIGHTSHIFT_SIMULATE === '1' ? 'WARN' : 'FAIL';

  let sdk;
  let check;
  let sdkEnv;
  try {
    sdk = await import('@anthropic-ai/claude-agent-sdk');
    check = await import('../server/agents/claude-check.js');
    ({ sdkEnv } = await import('../server/agents/worker.js'));
  } catch (err) {
    line('FAIL', 'Claude Agent SDK', `could not load: ${redact(err.message)}. Run npm install.`);
    return;
  }

  // The app's full check (CONTRACTS K.2), so the doctor and the app's Claude panel agree:
  // the same environment filtering (no database URLs or secrets, and no API key unless the owner
  // switched API key mode on), the same refusal of a key before anything is billed, the same tiny
  // Haiku question. The doctor runs it in this process instead of a forked worker.
  const env = sdkEnv(process.env, { allowApiKey: keyMode });
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'nightshift-doctor/0.0.1';
  const r = await check.runClaudeCheck({ depth: 'full' }, { sdk, env, allowApiKey: keyMode });
  const c = r.structured;
  const source = c.source && c.source !== 'none' ? ` Credential: ${c.source}.` : '';
  const cost = `Estimated cost $${(Number(c.cost_usd) || 0).toFixed(4)}.`;

  if (c.state === 'blocked') {
    line(bad, 'Claude login', `Claude Code on this machine offered an API key (${c.source}), not a Claude plan. `
      + 'The test call was stopped before it ran. Sign in with your Claude plan (run "claude", then /login), '
      + 'or set auth.mode to "api_key" in config/nightshift.config.json if you want runs billed to the key.');
    return;
  }
  if (c.state === 'not_signed_in') {
    line(bad, 'Claude login', `not signed in or the sign-in cannot be used.${source} ${SIGN_IN}`);
    return;
  }
  if (c.state === 'connected' && c.answered) {
    line('OK', 'Claude login', `answered using ${c.source === 'oauth' ? 'your Claude plan login (oauth)' : `credential "${c.source}"`}`
      + `${c.email ? ` as ${c.email}` : ''}. ${cost}`);
    return;
  }
  if (c.answered) {
    line('WARN', 'Claude login', `answered, but ${redact(c.message)}${source} ${cost}`);
    return;
  }
  line(bad, 'Claude login', `the test call failed: ${redact(c.message)}${source}`);
}

// Gmail and Drive (Phase 1.7). Only whether the values are there: never the values themselves.
function checkGoogle() {
  const id = Boolean(String(process.env.GOOGLE_CLIENT_ID || '').trim());
  const secret = Boolean(String(process.env.GOOGLE_CLIENT_SECRET || '').trim());
  const said = `GOOGLE_CLIENT_ID ${id ? 'set' : 'not set'}, GOOGLE_CLIENT_SECRET ${secret ? 'set' : 'not set'}.`;
  if (id && secret) line('OK', 'Google', `${said} Gmail drafts and Save to Drive can be offered.`);
  else if (!id && !secret) line('OK', 'Google', `${said} Optional. See docs/google-setup.md to turn on Gmail drafts and Save to Drive.`);
  else line('WARN', 'Google', `${said} Both are needed. See docs/google-setup.md.`);
}

async function main() {
  console.log('Nightshift doctor\n');
  checkOs();
  checkNode();
  checkNpm();
  checkGit();
  await checkPg();
  await checkEnvAndDb();
  const keyOk = checkApiKey();
  checkSimulate();
  checkGoogle();
  await checkClaudeLogin(keyOk);
  console.log(failed ? '\nSomething needs fixing. See the FAIL and MISSING lines above.' : '\nAll required checks passed.');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.log(`FAIL    doctor itself: ${redact(err && err.message)}`);
  process.exit(1);
});
