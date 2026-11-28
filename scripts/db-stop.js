// Stops Nightshift's own Postgres cluster. Safe to run when it is already stopped.
import { pgTool } from './lib/pg-bin.js';
import { dataDir, hasCluster, isMain, isRunning, logFile, run } from './db-start.js';

/** @returns {Promise<boolean>} true if a running server was stopped */
export async function stopDb({ quiet = false } = {}) {
  const log = quiet ? () => {} : (m) => console.log(m);
  if (!hasCluster() || !(await isRunning())) {
    log('Database is not running.');
    return false;
  }
  // 'fast' rolls back open transactions and exits cleanly; no recovery needed next start.
  const { code } = await run(pgTool('pg_ctl'), ['stop', '-w', '-t', '60', '-D', dataDir(), '-m', 'fast']);
  // On Windows, Ctrl+C can reach the postmaster too, so it may already be shutting down on its own.
  if (code !== 0 && (await isRunning())) {
    throw new Error(`Could not stop the Nightshift database. Check ${logFile()}.`);
  }
  log('Database stopped.');
  return true;
}

if (isMain(import.meta.url)) {
  stopDb().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
