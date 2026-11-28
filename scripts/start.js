// `npm start`: set up on first run, start the database, migrate, build the client
// if it is out of date, then start the server. Ctrl+C stops the database cleanly.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, loadEnv } from '../server/env.js';
import { setup } from './setup.js';
import { dataDir, hasCluster, isRunning, startDb } from './db-start.js';
import { stopDb } from './db-stop.js';
import { migrate } from '../server/db/migrate.js';
import { upgrade } from './upgrade.js';

const ENV_FILE = path.join(ROOT, '.env');
const CLIENT = path.join(ROOT, 'client');
const DIST_INDEX = path.join(CLIENT, 'dist', 'index.html');

function newestMtime(p) {
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return st.mtimeMs;
  let max = 0;
  for (const name of fs.readdirSync(p)) max = Math.max(max, newestMtime(path.join(p, name)));
  return max;
}

function clientNeedsBuild() {
  if (!fs.existsSync(DIST_INDEX)) return true;
  const built = fs.statSync(DIST_INDEX).mtimeMs;
  const sources = Math.max(
    newestMtime(path.join(CLIENT, 'src')),
    newestMtime(path.join(CLIENT, 'index.html')),
    newestMtime(path.join(CLIENT, 'vite.config.js')),
  );
  return sources > built;
}

function buildClient() {
  const vite = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  if (!fs.existsSync(vite)) throw new Error('Vite is not installed. Run "npm install" first.');
  return new Promise((resolve, reject) => {
    // Run vite with this same node binary: no shell, no npx, works with spaces in paths.
    const child = spawn(process.execPath, [vite, 'build', '--config', 'client/vite.config.js'], {
      cwd: ROOT,
      stdio: 'inherit',
      windowsHide: true,
    });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`Client build failed (exit ${code}).`))));
  });
}

let stopping = false;
// True when this process started the database, so a failed start can put it back as it was.
let startedDb = false;
// Set once the web server is listening, so Ctrl+C can close it before the database goes away.
let appServer = null;
let stopApp = null;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`\n${signal} received. Stopping Nightshift...`);
  if (appServer && stopApp) await stopApp(appServer).catch(() => {});
  try {
    // Only stop a cluster we own. A .env pointing at another Postgres is left alone.
    if (hasCluster()) await stopDb({ quiet: false });
  } catch (err) {
    console.error(err.message);
  }
  process.exit(0);
}

async function main() {
  if (!fs.existsSync(ENV_FILE) || !hasCluster()) {
    console.log('First run: setting up the Nightshift database...');
    const wasRunning = hasCluster() && (await isRunning());
    const r = await setup();
    startedDb = !r.external && !wasRunning;
  }
  loadEnv(ENV_FILE);
  if (!process.env.PORT) process.env.PORT = '4747';

  // Register before the database starts so a Ctrl+C during startup still stops it.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    process.on(sig, () => shutdown(sig));
  }

  if (hasCluster()) {
    const r = await startDb();
    if (!r.alreadyRunning) startedDb = true;
  }
  else console.log(`No database folder at ${dataDir()}; using the server in .env.`);
  await migrate();
  await upgrade();

  if (!fs.existsSync(path.join(CLIENT, 'vite.config.js'))) {
    console.log('No client found yet (client/vite.config.js is missing). Skipping the client build.');
  } else if (clientNeedsBuild()) {
    console.log('Building the client...');
    await buildClient();
  }

  if (process.env.ANTHROPIC_API_KEY) {
    const bar = '!'.repeat(72);
    console.warn(
      [
        '',
        bar,
        'NOTE: ANTHROPIC_API_KEY is set in this terminal or in .env.',
        'Nightshift ignores it. Agent runs use your Claude plan login only, and stop and ask',
        'if the plan hits its limit. Remove the variable so nothing else bills it.',
        bar,
        '',
      ].join('\n'),
    );
  }
  if (process.env.NIGHTSHIFT_SIMULATE === '1') {
    console.warn('SIMULATE MODE is on (NIGHTSHIFT_SIMULATE=1 in .env). Agent runs are fake and labelled SIMULATED.');
  }

  // server/index.js only listens by itself when it is the entry script, so call start() here.
  // start() prints the address once the port is really open.
  const mod = await import('../server/index.js');
  appServer = await mod.start();
  stopApp = mod.stop;
  console.log('Press Ctrl+C to stop.');
}

main().catch(async (err) => {
  console.error(`Nightshift could not start: ${err.message}`);
  if (startedDb) await stopDb({ quiet: true }).catch(() => {});
  process.exit(1);
});
