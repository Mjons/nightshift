// Drafts you can use (Phase 1.5): one renderer that turns a stored draft into readable text, the
// owner's Save to folder, and the Drafts list.
//
// The renderer is the one place a draft becomes text. Copy (GET /api/inbox/:id/text) and Save to
// folder (POST /api/inbox/:id/export) both call it, so the two always carry the same body.
//
// Saving is the only file write in Nightshift that an agent's words reach. Only the owner's
// button press calls exportDraft (through the route, behind the session and CSRF checks). No
// agent, queue, ticker or background job imports it; a test checks that.
//
// Red line: nothing is ever written inside the High Signal project folder (SAMPLE_PROJECT_DIR).
// Nor inside the shared workspace folder, which every company without its own folder lets its
// agents read. Both checks run on resolved real paths, before any folder is made and again after.
import fs from 'node:fs';
import path from 'node:path';
import { query } from '../db/pool.js';
import { config } from '../config.js';
import { ROOT, resolveFromRoot } from '../env.js';
import { logEvent } from '../events/log.js';
import { dayKey } from '../clock.js';
import { HttpError, badRequest, conflict, notFound } from '../routes/http.js';
import { getCompanyById, isHighSignal } from './company.js';
import {
  DRAFTS_FOLDER, STATUS_LABEL, draftStatus, draftTitle, renderCopyText, renderDraftFile, safeFileTitle, draftFileName, oneLine,
} from './draft-text.js';

export {
  DRAFTS_FOLDER, STATUS_LABEL, draftStatus, isGeneralDraft, draftTitle, renderDraftBody, renderCopyText, renderDraftFile,
  safeFileTitle, draftFileName,
} from './draft-text.js';

// ---- where a company's drafts go --------------------------------------------------------------

// Nightshift's own exports folder: <project>/exports, outside workspace. The folder check
// (checkWorkspaceDir) refuses every folder inside the project except workspace, so no company's
// agents can ever be given read access here. Tests point it at a temporary folder.
let exportsRootOverride = null;
export function _setExportsRoot(dir) { exportsRootOverride = dir || null; }
const exportsRoot = () => exportsRootOverride || path.join(ROOT, 'exports');

const isWin = process.platform === 'win32';
const key = (p) => (isWin ? p.toLowerCase() : p);

/** The real path of p, or of its nearest existing parent plus the rest, for a path not made yet. */
export function realish(p) {
  let cur = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const up = path.dirname(cur);
      if (up === cur) return path.resolve(p);
      rest.push(path.basename(cur));
      cur = up;
    }
  }
}

/** True when child is parent or inside it (case-insensitive on Windows). */
export function within(child, parent) {
  const c = key(path.resolve(child));
  const p = key(path.resolve(parent));
  if (c === p) return true;
  return c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
}

/** The High Signal project folder, as a real path, or null when it is not set. */
function sampleFolder() {
  const raw = process.env.SAMPLE_PROJECT_DIR;
  return raw ? realish(resolveFromRoot(raw)) : null;
}

/** True when writing to dir would touch the High Signal project folder. */
export function inSampleFolder(dir) {
  const sample = sampleFolder();
  return Boolean(sample) && within(realish(dir), sample);
}

/**
 * The folders every company without a folder of its own lets its agents read: the project's
 * workspace and the configured default folder. Anything saved inside them could be read by
 * another company's agents.
 */
function sharedFolders() {
  const list = [path.join(ROOT, 'workspace'), resolveFromRoot(config.company_defaults?.workspace_dir || './workspace')];
  return list.map(realish);
}

/** True when dir is inside a folder agents of other companies may read. */
export function inSharedFolder(dir) {
  const real = realish(dir);
  return sharedFolders().some((shared) => within(real, shared));
}

/** A company's own subfolder name: its slug made safe, else its id. */
function companyPart(company) {
  const s = safeFileTitle(String(company.slug || '').replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, ''));
  return s && s !== 'Draft' ? s : String(company.id);
}

/**
 * Where this company's saved drafts go. -> { dir, where: 'company'|'exports', reason }
 * - its own folder, when that folder is outside the shared workspace: <folder>/nightshift-drafts.
 *   Its own agents read that folder; no other company's do.
 * - everything else goes to Nightshift's own exports folder, <project>/exports/<slug>, which no
 *   agent reads: High Signal (reason 'highsignal'), a company on the shared default folder
 *   ('default'), a company whose own folder is inside the shared workspace ('workspace', since
 *   default-folder companies read all of it), and any target that would land in the High Signal
 *   folder ('sample').
 * Throws 409 when even the exports folder would be inside the High Signal folder or the shared
 * workspace, or when the company's own folder is gone.
 */
export function exportTarget(company) {
  const fallback = (reason) => ({ dir: path.join(exportsRoot(), companyPart(company)), where: 'exports', reason });
  let target;
  if (isHighSignal(company)) {
    target = fallback('highsignal');
  } else if (company.workspace_dir) {
    if (!fs.existsSync(company.workspace_dir)) {
      throw conflict('folder_missing', `Your company folder is not there any more: ${company.workspace_dir}. Change it in Manage companies.`);
    }
    const own = path.join(company.workspace_dir, DRAFTS_FOLDER);
    target = inSharedFolder(own) ? fallback('workspace') : { dir: own, where: 'company', reason: 'own_folder' };
  } else {
    target = fallback('default');
  }
  if (inSampleFolder(target.dir)) target = fallback('sample');
  checkTarget(target);
  return target;
}

/** The red lines on a target: never inside the High Signal folder, never inside the shared workspace. */
function checkTarget(target) {
  if (inSampleFolder(target.dir)) {
    throw conflict('blocked_folder', 'Drafts are never saved inside the High Signal folder. Nothing was saved.');
  }
  if (inSharedFolder(target.dir)) {
    throw conflict('blocked_folder', "Drafts are never saved in the shared workspace folder, where other companies' agents read. Nothing was saved.");
  }
}

/** Writes text to dir under the first free name. Exclusive create: two presses never share a file. */
function writeNew(dir, day, title, text) {
  for (let n = 1; n <= 500; n++) {
    const name = draftFileName(day, title, n);
    const full = path.join(dir, name);
    try {
      fs.writeFileSync(full, text, { encoding: 'utf8', flag: 'wx' });
      return { name, full };
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw conflict('too_many', 'There are too many saved drafts with this title today. Nothing was saved.');
}

// ---- reading drafts ---------------------------------------------------------------------------

/** One draft_review item with its task and the agent's name, in this company. 404 otherwise. */
export async function loadDraft(companyId, itemId) {
  const { rows: [row] } = await query(
    `select n.id, n.kind, n.title, n.state, n.resolution, n.created_at, n.resolved_at, n.task_id,
            t.subject_label, t.result, t.finished_at, a.name as agent_name
       from needs_you n
       join task t on t.id = n.task_id and t.company_id = n.company_id
       left join agent a on a.id = coalesce(n.agent_id, t.owner_agent_id) and a.company_id = n.company_id
      where n.id = $1 and n.company_id = $2 and n.kind = 'draft_review'`, [itemId, companyId]);
  if (!row || !row.result || typeof row.result !== 'object') throw notFound('No such draft.');
  return row;
}

/** Copy: the draft as text. -> { title, text } */
export async function draftText(companyId, itemId) {
  const d = await loadDraft(companyId, itemId);
  return { title: draftTitle(d.result, d), text: renderCopyText(d.result, d) };
}

/**
 * Copy is a person's action, so it is logged (Phase 1.7): the client calls this after the text
 * reached the clipboard. The text itself is fetched ahead, when the page opens, so the GET cannot be
 * the log entry. -> { ok: true }
 */
export async function logCopied({ companyId, memberId, itemId }) {
  const d = await loadDraft(companyId, itemId);
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'draft.copied', subject_type: 'task', subject_id: d.task_id,
    details: { needs_you_id: d.id },
  });
  return { ok: true };
}

/**
 * Save to folder. Only the owner's button press calls this (POST /api/inbox/:id/export).
 * -> { file, path, folder, where, agents_read }
 */
export async function exportDraft({ companyId, memberId, itemId }) {
  const d = await loadDraft(companyId, itemId);
  const company = await getCompanyById(companyId);
  if (!company) throw notFound();
  const day = dayKey(company.timezone);
  const target = exportTarget(company);

  try {
    fs.mkdirSync(target.dir, { recursive: true });
  } catch {
    throw new HttpError(500, 'save_failed', `Could not make the folder ${target.dir}. Nothing was saved.`);
  }
  // Again on the folder as it now is: a link made in between must not lead anywhere it may not.
  checkTarget(target);

  const status = draftStatus(d);
  const text = renderDraftFile(d.result, d, { company: company.name, agent: d.agent_name, day, status });
  const title = draftTitle(d.result, d);
  let written;
  try {
    written = writeNew(target.dir, day, title, text);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(500, 'save_failed', `Could not save the file in ${target.dir}. Nothing was saved.`);
  }

  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'draft.exported', subject_type: 'task', subject_id: d.task_id,
    details: { file: written.name, needs_you_id: d.id, where: target.where, reason: target.reason, status },
  });
  return {
    file: written.name,
    path: written.full,
    folder: target.dir,
    where: target.where,
    reason: target.reason,
    // Only a company's own folder (outside the shared workspace) is read by agents: its own.
    // The exports folder is Nightshift's own and no agent reads it.
    agents_read: target.where === 'company',
  };
}

// ---- the Drafts list --------------------------------------------------------------------------

export const LIST_FILTERS = Object.freeze(['all', 'waiting', 'approved', 'sent_back']);
export const LIST_MAX = 100;
export const LIST_DEFAULT = 50;
export const SEARCH_MAX = 100;

const FILTER_SQL = {
  all: 'true',
  waiting: `n.state = 'open'`,
  approved: `n.state = 'resolved' and n.resolution in ('approved_untouched', 'approved_edited')`,
  sent_back: `n.state = 'resolved' and n.resolution = 'sent_back'`,
};

/** The module's status. The list routes answer 403 locked until it is unlocked. */
export async function draftsStatus(companyId) {
  const { rows } = await query(
    `select status from module_state where company_id = $1 and module = 'drafts'`, [companyId]);
  return rows[0]?.status || 'locked';
}

/**
 * Every draft the agents wrote for this company (each Needs You draft, open or done), newest
 * first. opts: { q (searches the title), filter, limit, offset }.
 * -> { drafts: [{ id, task_id, title, subject_label, agent_name, status, status_label, created_at, resolved_at }],
 *      total, counts: { all, waiting, approved, sent_back }, limit, offset }
 */
export async function listDrafts(companyId, { q = '', filter = 'all', limit = LIST_DEFAULT, offset = 0 } = {}) {
  if (!LIST_FILTERS.includes(filter)) throw badRequest('filter must be all, waiting, approved or sent_back.');
  const lim = Math.min(Math.max(1, Math.floor(Number(limit)) || LIST_DEFAULT), LIST_MAX);
  const off = Math.max(0, Math.floor(Number(offset)) || 0);
  const search = String(q || '').trim().slice(0, SEARCH_MAX);
  const pattern = search ? `%${search.replace(/[\\%_]/g, '\\$&')}%` : null;
  // The title a person sees: the draft's own title (general drafts), else the item title.
  const TITLE = `coalesce(nullif(btrim(t.result->>'title'), ''), n.title)`;
  const from = `
    from needs_you n
    join task t on t.id = n.task_id and t.company_id = n.company_id and t.result is not null`;
  const where = `
   where n.company_id = $1 and n.kind = 'draft_review'
     and ($2::text is null or ${TITLE} ilike $2 or coalesce(t.subject_label, '') ilike $2)`;

  const [list, counts] = await Promise.all([
    query(
      `select n.id, n.task_id, ${TITLE} as title, t.subject_label, n.state, n.resolution,
              n.created_at, n.resolved_at, a.name as agent_name, (t.result ? 'rule_checks') as is_page
         ${from}
         left join agent a on a.id = coalesce(n.agent_id, t.owner_agent_id) and a.company_id = n.company_id
         ${where} and ${FILTER_SQL[filter]}
        order by n.created_at desc, n.id desc
        limit $3 offset $4`, [companyId, pattern, lim, off]),
    query(
      `select count(*)::int as "all",
              count(*) filter (where ${FILTER_SQL.waiting})::int as waiting,
              count(*) filter (where ${FILTER_SQL.approved})::int as approved,
              count(*) filter (where ${FILTER_SQL.sent_back})::int as sent_back
         ${from} ${where}`, [companyId, pattern]),
  ]);

  const c = counts.rows[0];
  return {
    drafts: list.rows.map((r) => {
      const status = draftStatus(r);
      return {
        id: r.id,
        task_id: r.task_id,
        title: oneLine(r.title) || 'Draft',
        subject_label: r.subject_label || null,
        agent_name: r.agent_name || null,
        kind: r.is_page ? 'page' : 'draft',
        status,
        status_label: STATUS_LABEL[status],
        created_at: r.created_at,
        resolved_at: r.resolved_at,
      };
    }),
    total: c[filter],
    counts: c,
    limit: lim,
    offset: off,
  };
}
