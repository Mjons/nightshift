// Starts Nightshift's own Postgres cluster (the .pgdata folder in the project).
// Also holds the cluster helpers that setup.js, db-stop.js and start.js share.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ROOT } from '../server/env.js';
import { pgTool } from './lib/pg-bin.js';

export const IS_WIN = process.platform === 'win32';

export function dataDir() {
  const p = process.env.NIGHTSHIFT_PGDATA;
  return p ? path.resolve(ROOT, p) : path.join(ROOT, '.pgdata');
}

export function logFile() {
  return path.join(ROOT, '.pglog', 'postgres.log');
}

/** True once initdb has finished in the data folder. */
export function hasCluster() {
  return fs.existsSync(path.join(dataDir(), 'PG_VERSION'));
}

export function dbPort() {
  if (process.env.PGPORT) return Number(process.env.PGPORT);
  try {
    const port = new URL(process.env.ADMIN_DATABASE_URL).port;
    if (port) return Number(port);
  } catch {}
  return 5433;
}

/**
 * Run a program without a shell (paths contain spaces on Windows).
 * capture=false uses stdio 'ignore' and waits for 'exit': pg_ctl start hands its
 * stdio handles to the postmaster, so with pipes 'close' would never fire on Windows.
 */
export function run(cmd, args, { capture = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore',
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    if (capture) {
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
    }
    child.on('error', reject);
    child.on(capture ? 'close' : 'exit', (code) => resolve({ code, stdout, stderr }));
  });
}

/** pg_ctl status: 0 running, 3 not running, 4 no usable data folder. */
export async function isRunning() {
  if (!hasCluster()) return false;
  const { code } = await run(pgTool('pg_ctl'), ['status', '-D', dataDir()], { capture: true });
  return code === 0;
}

export async function isReady(port = dbPort()) {
  const { code } = await run(pgTool('pg_isready'), ['-h', '127.0.0.1', '-p', String(port), '-t', '2', '-q']);
  return code === 0;
}

export async function waitReady(port = dbPort(), timeoutMs = 30000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await isReady(port)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

/** Last lines of the server log, with anything that looks like a password blanked out. */
export function logTail(lines = 12) {
  try {
    const text = fs.readFileSync(logFile(), 'utf8');
    return text
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-lines)
      .map((l) => l.replace(/password\s+'[^']*'/gi, "password '***'").replace(/:\/\/[^@\s]*@/g, '://***@'))
      .join('\n');
  } catch {
    return '';
  }
}

function staleHint() {
  return (
    `If no Postgres is actually running, the file ${path.join(dataDir(), 'postmaster.pid')} is left over ` +
    'from a crash or power cut. Delete that one file and run the command again.'
  );
}

/**
 * Start the cluster unless it is already up.
 * @returns {Promise<{ alreadyRunning: boolean, port: number }>}
 */
export async function startDb({ quiet = false } = {}) {
  const log = quiet ? () => {} : (m) => console.log(m);
  const port = dbPort();
  if (!hasCluster()) {
    throw new Error(`No Nightshift database folder at ${dataDir()}. Run "npm run setup" first.`);
  }

  if (await isRunning()) {
    // pg_ctl status trusts postmaster.pid. On Windows a stale pid can point at an
    // unrelated process that reused the number, so confirm the server answers.
    if (await waitReady(port, 10000)) {
      log(`Database already running on port ${port}.`);
      return { alreadyRunning: true, port };
    }
    throw new Error(
      `pg_ctl says the Nightshift database is running, but nothing answers on port ${port}. ${staleHint()}`,
    );
  }

  fs.mkdirSync(path.dirname(logFile()), { recursive: true });
  let opts = `-p ${port} -c listen_addresses=127.0.0.1`;
  // TCP only. The default socket folder (/var/run/postgresql) is usually not writable for us.
  if (!IS_WIN) opts += ' -c unix_socket_directories=';
  // -o and its value are one argv element each; pg_ctl passes the string on to postgres.
  const { code } = await run(pgTool('pg_ctl'), [
    'start', '-w', '-t', '60', '-D', dataDir(), '-l', logFile(), '-o', opts,
  ]);

  if (code !== 0) {
    const tail = logTail();
    let hint = `Check the log at ${logFile()}.`;
    if (/lock file .* already exists/i.test(tail)) hint = staleHint();
    else if (/could not bind|address already in use/i.test(tail)) {
      hint = `Port ${port} is taken by another program. Change PGPORT and the port in the three URLs in .env, or stop that program.`;
    }
    throw new Error(`The Nightshift database did not start. ${hint}${tail ? `\nLast log lines:\n${tail}` : ''}`);
  }
  if (!(await waitReady(port, 30000))) {
    throw new Error(`The Nightshift database started but does not answer on port ${port}. Check ${logFile()}.`);
  }
  log(`Database started on port ${port}.`);
  return { alreadyRunning: false, port };
}

export function isMain(metaUrl) {
  if (!process.argv[1]) return false;
  const self = fileURLToPath(metaUrl);
  let arg = path.resolve(process.argv[1]);
  try {
    arg = fs.realpathSync(arg);
  } catch {}
  return IS_WIN ? self.toLowerCase() === arg.toLowerCase() : self === arg;
}

if (isMain(import.meta.url)) {
  startDb().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
