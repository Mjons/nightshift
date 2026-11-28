// Company setup (C.1): what the owner tells Nightshift about the business at setup, and the few
// settings they can change later. The folder check is strict because agents may read everything
// in that folder: it must never expose Nightshift's own settings, the whole disk or the whole
// home folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../env.js';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { HttpError, badRequest, str } from '../routes/http.js';
import { TEMPLATES, companyFolder } from './company.js';

export const NAME_MAX = 60;
export const DESCRIPTION_MAX = 280;
export const RED_LINE_MAX = 200;
export const RED_LINES_MAX = 10;
const FOLDER_MAX = 1000;
const CONTROL = /[\u0000-\u001F\u007F]/;

const badFolder = (message) => new HttpError(400, 'bad_folder', message);

/**
 * Checks the folder agents may read. Empty or missing means "use the default" (null).
 * Otherwise -> the resolved real path, or throws 400 bad_folder with a plain message.
 * opts (tests): platform, root, home, stat(p), realpath(p).
 */
export function checkWorkspaceDir(raw, opts = {}) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw badFolder('Write the folder as a path, or leave it empty.');
  const given = raw.trim();
  if (!given) return null;
  if (given.length > FOLDER_MAX || CONTROL.test(given)) throw badFolder('That folder path is not valid.');

  const platform = opts.platform || process.platform;
  const api = platform === 'win32' ? path.win32 : path.posix;
  const stat = opts.stat || fs.statSync;
  const realpath = opts.realpath || fs.realpathSync;
  // Windows paths are case-insensitive, so C:\Nightshift and c:\nightshift are the same folder.
  const key = (p) => (platform === 'win32' ? p.toLowerCase() : p);
  const real = (p) => {
    try { return api.resolve(realpath(p)); } catch { return api.resolve(p); }
  };
  const same = (a, b) => key(a) === key(b);
  const within = (child, parent) => {
    const base = parent.endsWith(api.sep) ? parent : parent + api.sep;
    return same(child, parent) || key(child).startsWith(key(base));
  };

  if (!api.isAbsolute(given)) {
    throw badFolder('Give the full path of the folder, starting from the drive letter or from /.');
  }
  let st;
  try { st = stat(given); } catch { throw badFolder('That folder does not exist on this computer.'); }
  if (!st.isDirectory()) throw badFolder('That path is a file, not a folder.');
  let resolved;
  try { resolved = api.resolve(realpath(given)); } catch { throw badFolder('That folder could not be opened.'); }

  if (same(resolved, api.parse(resolved).root)) {
    throw badFolder('That is the top of a whole drive. Pick the one folder agents need.');
  }
  if (same(resolved, real(opts.home ?? os.homedir()))) {
    throw badFolder('That is your whole home folder. Pick the one folder agents need inside it.');
  }
  const project = real(opts.root ?? ROOT);
  // Nightshift's own workspace folder is the one place inside the project agents may read:
  // everything in it except the README is git-ignored and holds nothing of Nightshift's.
  if (within(resolved, real(api.join(project, 'workspace')))) return resolved;
  if (same(resolved, project)) {
    throw badFolder("That is Nightshift's own folder. Agents may not read its settings. Use its workspace folder or one outside it.");
  }
  if (within(resolved, project)) {
    throw badFolder("That folder is inside Nightshift's own folder. Use its workspace folder or one outside it.");
  }
  if (within(project, resolved)) {
    throw badFolder('That folder holds Nightshift itself, so agents could read its settings. Pick a narrower folder.');
  }
  return resolved;
}

/**
 * Red lines as typed, one per entry. Blank entries are dropped (a textarea split on new lines
 * has them), repeats are kept once. -> string[] or undefined when not given.
 */
export function parseRedLines(v) {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw badRequest('red_lines must be a list of lines.');
  const out = [];
  for (const raw of v) {
    if (typeof raw !== 'string') throw badRequest('Each red line must be text.');
    const t = raw.replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ').trim();
    if (!t) continue;
    if (t.length > RED_LINE_MAX) throw badRequest(`A red line can be at most ${RED_LINE_MAX} characters.`);
    if (CONTROL.test(t)) throw badRequest('A red line has characters that are not allowed.');
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  if (out.length > RED_LINES_MAX) throw badRequest(`Keep it to at most ${RED_LINES_MAX} red lines.`);
  return out;
}

function parseBool(body, key) {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') throw badRequest(`${key} must be true or false.`);
  return v;
}

function parseDescription(body) {
  return str(body, 'description', { min: 0, max: DESCRIPTION_MAX, required: false, singleLine: true });
}

/**
 * The `company` part of POST /api/setup. -> null when it is missing (old clients: High Signal as
 * before), else { name, description, template, workspace_dir, red_lines, web_search }.
 * Everything that touches the disk is checked here, before the setup transaction opens.
 */
export function parseSetupCompany(raw, opts) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('company must be an object.');
  const template = raw.template;
  if (!TEMPLATES.includes(template)) throw badRequest('Pick a template: blank or highsignal.');
  return {
    name: str(raw, 'name', { max: NAME_MAX, singleLine: true }),
    description: parseDescription(raw),
    template,
    workspace_dir: checkWorkspaceDir(raw.workspace_dir, opts),
    red_lines: parseRedLines(raw.red_lines),
    web_search: parseBool(raw, 'web_search'),
  };
}

/** PATCH /api/company body. -> only the fields that were sent. */
export function parseCompanyPatch(body, opts) {
  const out = {};
  // M.2: the current company can be renamed. The template stays as it was made.
  if (body.name !== undefined) out.name = str(body, 'name', { max: NAME_MAX, singleLine: true });
  if (body.description !== undefined) out.description = parseDescription(body) ?? '';
  if (body.red_lines !== undefined) {
    const lines = parseRedLines(body.red_lines) ?? [];
    if (!lines.length) throw badRequest('Keep at least one red line.');
    out.red_lines = lines;
  }
  if (body.web_search !== undefined) out.web_search = parseBool(body, 'web_search') ?? false;
  if (body.workspace_dir !== undefined) out.workspace_dir = checkWorkspaceDir(body.workspace_dir, opts);
  return out;
}

const defaultRedLines = () => (Array.isArray(config.company_defaults?.red_lines) ? [...config.company_defaults.red_lines] : []);

/**
 * Writes the company part of setup, inside the setup transaction. `setup` is parseSetupCompany's
 * result (null = old client). Logs company.set_up. -> the updated company row.
 */
export async function applyCompanySetup(client, { companyId, memberId, setup }) {
  const { rows: [current] } = await client.query('select * from company where id = $1 for update', [companyId]);
  let row;
  if (!setup) {
    // Phase 0 and Phase 1 clients: the High Signal sample, exactly as it was.
    ({ rows: [row] } = await client.query(
      `update company set template = 'highsignal', web_search = true, setup_done = true where id = $1 returning *`,
      [companyId]));
  } else if (setup.template === 'highsignal') {
    // The sample's applicant red lines stay; lines the owner typed are added to them.
    const have = Array.isArray(current.red_lines) ? current.red_lines : [];
    const extra = (setup.red_lines || []).filter((l) => !have.some((h) => h.toLowerCase() === l.toLowerCase()));
    ({ rows: [row] } = await client.query(
      `update company set name = $2, description = $3, template = 'highsignal', red_lines = $4,
              workspace_dir = $5, web_search = $6, setup_done = true
        where id = $1 returning *`,
      [companyId, setup.name, setup.description ?? current.description ?? '', JSON.stringify([...have, ...extra]),
        setup.workspace_dir, setup.web_search ?? true]));
  } else {
    const lines = setup.red_lines?.length ? setup.red_lines : defaultRedLines();
    ({ rows: [row] } = await client.query(
      `update company set name = $2, description = $3, template = 'blank', red_lines = $4,
              workspace_dir = $5, web_search = $6, setup_done = true
        where id = $1 returning *`,
      [companyId, setup.name, setup.description ?? '', JSON.stringify(lines), setup.workspace_dir,
        setup.web_search ?? config.company_defaults?.web_search === true]));
    // The Applicant Reader only reads the High Signal sample. Kept for history, never shown or run.
    await client.query(
      `update agent set retired = true where company_id = $1 and kind = 'worker' and playbook = 'applicant-review'`,
      [companyId]);
  }
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'company.set_up', subject_type: 'company', subject_id: companyId,
    details: {
      template: row.template,
      has_folder: Boolean(row.workspace_dir),
      web_search: row.web_search,
      red_lines: Array.isArray(row.red_lines) ? row.red_lines.length : 0,
    },
  }, client);
  return row;
}

/** PATCH /api/company. Logs company.updated with the fields that really changed. -> the row. */
export async function updateCompany(client, { companyId, memberId, patch }) {
  const { rows: [current] } = await client.query('select * from company where id = $1 for update', [companyId]);
  const changed = Object.keys(patch).filter((f) => JSON.stringify(patch[f] ?? null) !== JSON.stringify(current[f] ?? null));
  if (!changed.length) return current;
  const values = changed.map((f) => (f === 'red_lines' ? JSON.stringify(patch[f]) : patch[f]));
  const sets = changed.map((f, i) => `${f} = $${i + 2}`).join(', ');
  const { rows: [row] } = await client.query(
    `update company set ${sets} where id = $1 returning *`, [companyId, ...values]);
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'company.updated', subject_type: 'company', subject_id: companyId, details: { fields: changed },
  }, client);
  return row;
}

/** The company as State and PATCH /api/company show it. */
export function companyShape(company) {
  let folder = null;
  try {
    folder = companyFolder(company, { create: false });
  } catch {
    // The High Signal folder comes from .env; a missing entry shows as no folder, not an error page.
  }
  return {
    id: company.id,
    name: company.name,
    red_lines: company.red_lines || [],
    description: company.description || '',
    template: company.template,
    web_search: company.web_search === true,
    folder,
    folder_is_default: !company.workspace_dir,
  };
}
