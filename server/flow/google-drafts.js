// Put in Gmail drafts and Save to Drive (Phase 1.7): the owner's two buttons on a draft page.
//
// Only the owner's button press calls these, through routes/google.js behind the session and the
// X-Nightshift header. No agent, queue, ticker or background job imports this file; a test checks it.
// Agents get no tool for Google at all.
//
// Nothing is ever sent. Gmail gets a draft (drafts.create) that waits in the owner's Drafts folder
// until the owner presses Send in Gmail. This file has no way to send, and a test scans the server
// for any sending call.
//
// Applicant pages and the High Signal sample never go to Google: refused here with 403, whatever
// the client shows.
import crypto from 'node:crypto';
import { HttpError, badRequest, notFound } from '../routes/http.js';
import { logEvent } from '../events/log.js';
import { dayKey } from '../clock.js';
import { getCompanyById, isHighSignal } from './company.js';
import { loadDraft, draftStatus } from './drafts.js';
import { draftTitle, renderEmailBody, renderDraftHtml, isGeneralDraft, oneLine } from './draft-text.js';
import {
  HIGHSIGNAL_MESSAGE, callGoogle, endpoints, googleRefused, rememberFolder, requireConnection,
} from './google.js';

/**
 * Gmail's drafts for the connected account. authuser picks that account even when several Google
 * accounts are signed in to the browser (mail/u/0 would open whichever is first).
 */
export function gmailDraftsUrl(email) {
  return `https://mail.google.com/mail/?authuser=${encodeURIComponent(String(email || ''))}#drafts`;
}
export const DRIVE_FOLDER_NAME = 'Nightshift drafts';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const DOC_MIME = 'application/vnd.google-apps.document';
export const TO_MAX = 10;
const TO_RAW_MAX = 2600;
const ID_RE = /^[A-Za-z0-9_-]{1,200}$/;

// ---- addresses and the message (pure) ----------------------------------------------------------

// A plain address only: local part and domain, no display name, no quotes, no brackets, no comments.
const ADDRESS = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const CONTROL = /[\u0000-\u001F\u007F]/;

/**
 * The To field: plain email addresses separated by commas, at most 10, or empty.
 * -> a list without repeats. Throws a plain 400 for anything else.
 */
export function parseRecipients(raw) {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'string') throw badRequest('To must be text: email addresses separated by commas.');
  if (raw.length > TO_RAW_MAX) throw badRequest('To is too long.');
  if (CONTROL.test(raw)) throw badRequest('To has characters that are not allowed. Use plain email addresses separated by commas.');
  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  if (parts.length > TO_MAX) throw badRequest(`To can have at most ${TO_MAX} addresses.`);
  const out = [];
  for (const p of parts) {
    const at = p.lastIndexOf('@');
    if (p.length > 254 || at < 1 || at > 64 || !ADDRESS.test(p)) {
      throw badRequest(`"${p.slice(0, 60)}" is not a plain email address. Use addresses like name@example.com, separated by commas.`);
    }
    if (!out.some((x) => x.toLowerCase() === p.toLowerCase())) out.push(p);
  }
  return out;
}

/** A header value on one line: CR, LF and every other control character are taken out. */
export function headerValue(v) {
  return String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/[\u0000-\u001F\u007F]/g, '').trim();
}

/** A subject as RFC 2047 encoded words (UTF-8, base64), folded so no line gets long. */
export function encodeSubject(subject) {
  const s = headerValue(subject) || 'Draft';
  const words = [];
  let chunk = '';
  for (const ch of Array.from(s)) {
    // 39 bytes of text make 52 base64 characters, so even the first line, after "Subject: ",
    // stays under 78 characters and every encoded word under RFC 2047's 75.
    if (Buffer.byteLength(chunk + ch, 'utf8') > 39) {
      words.push(chunk);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, 'utf8').toString('base64')}?=`).join('\r\n ');
}

/**
 * An RFC 2822 message: To (when given), Subject, then a UTF-8 text/plain body in base64.
 * No From: Gmail fills in the connected account.
 */
export function buildMessage({ to = [], subject, text }) {
  const head = [];
  if (to.length) head.push(`To: ${to.map(headerValue).join(', ')}`);
  head.push(`Subject: ${encodeSubject(subject)}`);
  head.push('MIME-Version: 1.0');
  head.push('Content-Type: text/plain; charset="UTF-8"');
  head.push('Content-Transfer-Encoding: base64');
  const body = Buffer.from(String(text ?? '').replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  return `${head.join('\r\n')}\r\n\r\n${body}`;
}

// ---- the guard ---------------------------------------------------------------------------------

/** The draft, its company and the live connection, or the plain refusal. */
async function draftForGoogle(companyId, itemId) {
  const d = await loadDraft(companyId, itemId); // 404 for another company's item, or not a draft
  const company = await getCompanyById(companyId);
  if (!company) throw notFound();
  if (isHighSignal(company)) throw new HttpError(403, 'highsignal', HIGHSIGNAL_MESSAGE);
  if (!isGeneralDraft(d.result)) {
    throw new HttpError(403, 'applicant_page', 'Applicant pages never go to Google. Use Copy or Save to folder.');
  }
  const conn = await requireConnection(companyId);
  return { d, company, conn };
}

// ---- Gmail -------------------------------------------------------------------------------------

/**
 * Put in Gmail drafts. Creates a draft in the connected account and never sends it. The body is
 * only the draft itself (renderEmailBody); the subject is its title.
 * -> { ok, recipients, gmail_url }
 */
export async function putInGmailDrafts({ companyId, memberId, itemId, to }) {
  const recipients = parseRecipients(to);
  const { d, conn } = await draftForGoogle(companyId, itemId);
  const raw = Buffer.from(buildMessage({ to: recipients, subject: draftTitle(d.result, d), text: renderEmailBody(d.result) }), 'utf8')
    .toString('base64url');
  const res = await callGoogle(conn, () => ({
    url: `${endpoints().gmail}/users/me/drafts`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ message: { raw } }),
  }));
  if (!res.ok) throw googleRefused(res, 'make the Gmail draft');
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'draft.gmail_drafted', subject_type: 'task', subject_id: d.task_id,
    details: { needs_you_id: d.id, recipients: recipients.length },
  });
  return { ok: true, recipients: recipients.length, gmail_url: gmailDraftsUrl(conn.account_email) };
}

// ---- Drive -------------------------------------------------------------------------------------

// One folder make at a time per connection, so two quick presses never make two folders.
const folderJobs = new Map();

async function ensureFolder(conn) {
  if (folderJobs.has(conn.id)) return folderJobs.get(conn.id);
  const job = (async () => {
    const drive = endpoints().drive;
    if (conn.drive_folder_id && ID_RE.test(conn.drive_folder_id)) {
      const r = await callGoogle(conn, () => ({ url: `${drive}/files/${encodeURIComponent(conn.drive_folder_id)}?fields=id,trashed` }));
      if (r.ok && r.body?.id && r.body.trashed !== true) return conn.drive_folder_id;
      // Gone or in the bin: make a new one. Anything else is Google refusing.
      if (!r.ok && r.status !== 404) throw googleRefused(r, 'find the Nightshift drafts folder');
    }
    const made = await callGoogle(conn, () => ({
      url: `${drive}/files?fields=id`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ name: DRIVE_FOLDER_NAME, mimeType: FOLDER_MIME }),
    }));
    if (!made.ok || typeof made.body?.id !== 'string' || !ID_RE.test(made.body.id)) {
      throw googleRefused(made, 'make the Nightshift drafts folder');
    }
    await rememberFolder(conn.id, made.body.id);
    return made.body.id;
  })();
  folderJobs.set(conn.id, job);
  try {
    return await job;
  } finally {
    folderJobs.delete(conn.id);
  }
}

/** Google's link to the doc, only when it is a Google https address; else the plain doc address. */
function docLink(id, link) {
  if (typeof link === 'string' && /^https:\/\/(docs|drive)\.google\.com\//.test(link) && !/[\s"'<>]/.test(link)) return link;
  return `https://docs.google.com/document/d/${id}/edit`;
}

/**
 * Save to Drive: the draft as a Google Doc in the "Nightshift drafts" folder (made once per
 * connection and remembered). Same text as Save to folder, sent as simple HTML. -> { ok, file_id, web_view_link, folder }
 */
export async function saveToDrive({ companyId, memberId, itemId }) {
  const { d, company, conn } = await draftForGoogle(companyId, itemId);
  const folderId = await ensureFolder(conn);
  const day = dayKey(company.timezone);
  const title = draftTitle(d.result, d);
  // The same text as Save to folder, as simple HTML, so the Doc gets real headings and lists.
  const text = renderDraftHtml(d.result, d, { company: company.name, agent: d.agent_name, day, status: draftStatus(d) });
  const name = `${day} ${oneLine(title) || 'Draft'}`.slice(0, 200);
  let boundary;
  do boundary = `nightshift-${crypto.randomBytes(16).toString('hex')}`; while (text.includes(boundary));
  const meta = JSON.stringify({ name, mimeType: DOC_MIME, parents: [folderId] });
  const body = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`
    + `--${boundary}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${text}\r\n`
    + `--${boundary}--\r\n`, 'utf8');
  const res = await callGoogle(conn, () => ({
    url: `${endpoints().upload}/files?uploadType=multipart&fields=id,webViewLink`,
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  }));
  if (!res.ok || typeof res.body?.id !== 'string' || !ID_RE.test(res.body.id)) throw googleRefused(res, 'save the doc');
  const fileId = res.body.id;
  await logEvent({
    company_id: companyId, actor_type: 'member', actor_id: memberId,
    kind: 'draft.drive_saved', subject_type: 'task', subject_id: d.task_id,
    details: { needs_you_id: d.id, file_id: fileId },
  });
  return { ok: true, file_id: fileId, web_view_link: docLink(fileId, res.body.webViewLink), folder: DRIVE_FOLDER_NAME };
}
