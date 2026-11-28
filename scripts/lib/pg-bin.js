// Finds the installed PostgreSQL binaries (initdb, pg_ctl, pg_isready, psql).
// Nightshift runs its own cluster with these binaries, so it never needs the
// postgres superuser password of the system install.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const IS_WIN = process.platform === 'win32';
const EXE = IS_WIN ? '.exe' : '';

const NOT_FOUND =
  'Could not find the PostgreSQL programs (pg_ctl, initdb). ' +
  'Install PostgreSQL, or add a line to .env pointing at its bin folder, for example ' +
  (IS_WIN ? 'PG_BIN=C:\\Program Files\\PostgreSQL\\17\\bin' : 'PG_BIN=/usr/lib/postgresql/17/bin');

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function hasTools(dir) {
  return isFile(path.join(dir, 'pg_ctl' + EXE)) && isFile(path.join(dir, 'initdb' + EXE));
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

// Highest version first. Numeric compare so "17" beats "9.6".
function byVersionDesc(a, b) {
  return b.localeCompare(a, undefined, { numeric: true });
}

function candidates() {
  const out = [];

  // PATH. On Windows, entries are sometimes wrapped in quotes.
  for (const raw of (process.env.PATH || '').split(path.delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, '$1');
    if (dir) out.push(dir);
  }

  if (IS_WIN) {
    const roots = new Set(
      [process.env.ProgramW6432, process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
        'C:\\Program Files', 'C:\\Program Files (x86)'].filter(Boolean),
    );
    for (const root of roots) {
      const base = path.join(root, 'PostgreSQL');
      for (const ver of listDirs(base).filter((v) => /^\d/.test(v)).sort(byVersionDesc)) {
        out.push(path.join(base, ver, 'bin'));
      }
    }
  } else {
    for (const ver of listDirs('/usr/lib/postgresql').sort(byVersionDesc)) {
      out.push(path.join('/usr/lib/postgresql', ver, 'bin'));
    }
    for (const name of listDirs('/usr').filter((n) => n.startsWith('pgsql-')).sort(byVersionDesc)) {
      out.push(path.join('/usr', name, 'bin'));
    }
    for (const base of ['/opt/homebrew/opt', '/usr/local/opt']) {
      for (const name of listDirs(base).filter((n) => n.startsWith('postgresql@')).sort(byVersionDesc)) {
        out.push(path.join(base, name, 'bin'));
      }
    }
    out.push('/opt/homebrew/bin', '/usr/local/bin', '/Applications/Postgres.app/Contents/Versions/latest/bin');
  }
  return out;
}

function versionOf(binDir) {
  // pg_ctl --version exits right away, so a captured spawnSync is safe here.
  const r = spawnSync(path.join(binDir, 'pg_ctl' + EXE), ['--version'], { encoding: 'utf8', windowsHide: true });
  const m = /(\d+(?:\.\d+)*)/.exec(r.stdout || '');
  return m ? m[1] : 'unknown';
}

let cached;

/** @returns {{ binDir: string, version: string }} */
export function findPgBin() {
  if (cached) return cached;

  const fromEnv = (process.env.PG_BIN || '').trim().replace(/^"(.*)"$/, '$1');
  if (fromEnv) {
    // Accept either the bin folder or the install folder above it.
    const dir = [fromEnv, path.join(fromEnv, 'bin')].find(hasTools);
    if (!dir) {
      throw new Error(
        `PG_BIN in .env is set to "${fromEnv}", but pg_ctl and initdb are not in that folder. ` +
          'Point PG_BIN at the PostgreSQL bin folder.',
      );
    }
    cached = { binDir: dir, version: versionOf(dir) };
    return cached;
  }

  const seen = new Set();
  for (const dir of candidates()) {
    const key = IS_WIN ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    if (hasTools(dir)) {
      cached = { binDir: dir, version: versionOf(dir) };
      return cached;
    }
  }
  throw new Error(NOT_FOUND);
}

/** Absolute path to a PostgreSQL program, with .exe on Windows. */
export function pgTool(name) {
  return path.join(findPgBin().binDir, name + EXE);
}
