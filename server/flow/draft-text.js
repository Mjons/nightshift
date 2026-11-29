// The one renderer for drafts (Phase 1.5): a stored draft (ApplicantPage or GeneralDraft) as
// readable markdown text, and safe file names. Pure: no database, no files, no clock.
// Copy and Save to folder both use it (through server/flow/drafts.js), and the dev mock imports it
// too, so every path to a draft's text gives the same words.
//
// Text from an agent is data. It is written out as text; nothing in it is run or read as instructions.

/** The folder name saved drafts go in, inside the company's own folder. */
export const DRAFTS_FOLDER = 'nightshift-drafts';

// ---- the renderer (pure) ----------------------------------------------------------------------

const RULE_LABEL = { revenue: 'Revenue', role: 'Role', track_record: 'Track record' };
const RULE_HINT = {
  revenue: 'Owns a business at $1M+ a year',
  role: 'VP or above at a $10M+ company',
  track_record: 'Built or scaled a business to that level before',
};
const RULE_STATUS = { shown: 'Shown', not_shown: 'Not shown', unclear: 'Unclear' };

/** Status words a person reads, for the file header and the list. */
export const STATUS_LABEL = Object.freeze({
  waiting: 'Waiting for your review',
  approved: 'Approved',
  approved_edited: 'Approved with your edits',
  sent_back: 'Sent back',
  resolved: 'Resolved',
});

/** A draft_review item -> waiting, approved, approved_edited, sent_back (or resolved). */
export function draftStatus(item) {
  if (!item || item.state === 'open') return 'waiting';
  if (item.resolution === 'approved_untouched') return 'approved';
  if (item.resolution === 'approved_edited') return 'approved_edited';
  if (item.resolution === 'sent_back') return 'sent_back';
  return 'resolved';
}

/** True for a GeneralDraft (Drafter or a specialist): a draft text and no rule checks. */
export function isGeneralDraft(result) {
  return Boolean(result) && typeof result === 'object' && typeof result.draft === 'string' && !Array.isArray(result.rule_checks);
}

// Text from an agent is data: it is written out as text, never run or read as instructions.
// Control characters (other than tab and new line) are dropped; line ends become \n.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
function plain(v) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/\r\n?/g, '\n').replace(CONTROL, '').replace(/[ \t]+$/gm, '').trim();
}
/** Agent text on one line, control characters dropped. */
export const oneLine = (v) => plain(v).replace(/\s+/g, ' ');

/** A list as "- item" lines; an item with several lines keeps them, indented under it. */
function bullets(list, empty) {
  const items = (Array.isArray(list) ? list : []).map(plain).filter(Boolean);
  if (!items.length) return empty;
  return items.map((t) => `- ${t.replace(/\n/g, '\n  ')}`).join('\n');
}

/** The draft's title: the draft's own title for a general draft, the page title for an applicant. */
export function draftTitle(result, item = {}) {
  if (isGeneralDraft(result)) {
    return oneLine(result.title) || oneLine(item.subject_label) || oneLine(item.title).replace(/^Draft:\s*/i, '') || 'Draft';
  }
  const who = oneLine(item.subject_label) || oneLine(result?.headline) || oneLine(result?.applicant_id);
  return who ? `Draft page: ${who}` : (oneLine(item.title) || 'Draft page');
}

/**
 * The body of a draft as markdown text, without its title. Copy puts "# title" and this on the
 * clipboard; Save to folder writes "# title", a short header, and this. Same body, both ways.
 */
export function renderDraftBody(result, item = {}) {
  const out = [];
  if (isGeneralDraft(result)) {
    const title = draftTitle(result, item);
    const forWhat = oneLine(item.subject_label);
    if (forWhat && !title.includes(forWhat)) out.push(`For: ${forWhat}`);
    if (plain(result.summary)) out.push(plain(result.summary));
    out.push(`## Draft\n\n${plain(result.draft) || 'Empty.'}`);
    out.push(`## Assumptions\n\n${bullets(result.assumptions, 'None.')}`);
    out.push(`## Questions for you\n\n${bullets(result.questions, 'None.')}`);
    out.push(`## Sources\n\n${bullets(result.sources, 'None listed.')}`);
    return out.join('\n\n') + '\n';
  }
  const page = result && typeof result === 'object' ? result : {};
  if (plain(page.headline)) out.push(plain(page.headline));
  if (plain(page.summary)) out.push(plain(page.summary));
  const checks = Array.isArray(page.rule_checks) ? page.rule_checks : [];
  const rules = checks.map((c) => {
    const lines = [`- ${RULE_LABEL[c?.rule] || oneLine(c?.rule)} (${RULE_HINT[c?.rule] || 'entry rule'}): ${RULE_STATUS[c?.status] || oneLine(c?.status)}`];
    lines.push(`  Evidence: ${oneLine(c?.evidence) || 'No evidence in the application.'}`);
    if (oneLine(c?.note)) lines.push(`  Note: ${oneLine(c.note)}`);
    return lines.join('\n');
  });
  out.push(`## Entry rules\n\n${rules.length ? rules.join('\n') : 'None.'}\n\nThis page checks the entry rules. It makes no decision. A person decides.`);
  out.push(`## Unverified\n\n${bullets(page.unverified, 'Nothing flagged.')}`);
  out.push(`## Questions to ask\n\n${bullets(page.questions, 'None.')}`);
  const web = (Array.isArray(page.web_checks) ? page.web_checks : [])
    .map((w) => [oneLine(w?.query), oneLine(w?.finding)])
    .filter(([q, f]) => q || f)
    .map(([q, f]) => `- ${q || 'Search'}: ${f || 'No finding.'}`);
  out.push(`## Web checks\n\n${web.length ? web.join('\n') : 'No web checks.'}`);
  out.push(`## Sources\n\n${bullets(page.sources, 'None listed.')}`);
  return out.join('\n\n') + '\n';
}

/** What Copy puts on the clipboard. */
export function renderCopyText(result, item = {}) {
  return `# ${draftTitle(result, item)}\n\n${renderDraftBody(result, item)}`;
}

/**
 * The saved file: title, a short header in plain words, then the same body as Copy.
 * meta: { company, agent, day, status } (status is a draftStatus key).
 */
export function renderDraftFile(result, item = {}, meta = {}) {
  const header = [
    `Company: ${oneLine(meta.company) || 'Not named'}`,
    `Drafted by: ${oneLine(meta.agent) || 'an agent'}`,
    `Date: ${oneLine(meta.day)}`,
    `Status: ${STATUS_LABEL[meta.status] || STATUS_LABEL.resolved}`,
  ].join('\n');
  return `# ${draftTitle(result, item)}\n\n${header}\n\n---\n\n${renderDraftBody(result, item)}`;
}

/**
 * The body of an email made from a draft (Put in Gmail drafts): only the draft itself, as plain
 * text. No title line (the title is the subject), no summary, assumptions, questions or sources.
 * An applicant page has no email body: it never goes to Google.
 */
export function renderEmailBody(result) {
  if (!isGeneralDraft(result)) return '';
  return `${plain(result.draft)}\n`;
}

const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * The saved file as simple HTML, for Save to Drive (Google converts it to a Doc): the same text as
 * Save to folder, with its markers turned into structure. "# " is the title heading, "## " a section
 * heading, "- " a list item (indented lines stay in it), "---" a rule, and other lines paragraphs.
 * Every piece of text is escaped: agent text is shown as text, never run or read as markup.
 */
export function renderDraftHtml(result, item = {}, meta = {}) {
  const lines = renderDraftFile(result, item, meta).split('\n');
  const out = [];
  let para = [];
  let list = null;
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(escapeHtml).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<ul>${list.map((li) => `<li>${li.map(escapeHtml).join('<br>')}</li>`).join('')}</ul>`);
    list = null;
  };
  for (const line of lines) {
    if (list && line.startsWith('  ') && line.trim()) {
      list[list.length - 1].push(line.trim());
      continue;
    }
    if (line.startsWith('- ')) {
      flushPara();
      if (!list) list = [];
      list.push([line.slice(2)]);
      continue;
    }
    flushList();
    if (!line.trim()) flushPara();
    else if (line.startsWith('## ')) { flushPara(); out.push(`<h2>${escapeHtml(line.slice(3))}</h2>`); }
    else if (line.startsWith('# ')) { flushPara(); out.push(`<h1>${escapeHtml(line.slice(2))}</h1>`); }
    else if (line.trim() === '---') { flushPara(); out.push('<hr>'); }
    else para.push(line);
  }
  flushPara();
  flushList();
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(draftTitle(result, item))}</title></head><body>${out.join('\n')}</body></html>\n`;
}

// ---- file names (pure) ------------------------------------------------------------------------

const TITLE_MAX_CHARS = 80;
const TITLE_MAX_BYTES = 160; // the whole name stays far under 255 bytes, the limit on Linux
const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/**
 * A title made safe as part of a file name on Windows and Linux: no control characters, no
 * characters Windows forbids, no path separators or "..", no leading or trailing dots and spaces,
 * not a reserved device name, at most 80 characters. Empty -> "Draft".
 */
export function safeFileTitle(title) {
  let s = String(title ?? '').normalize('NFC')
    // Control characters, and invisible or direction-changing ones that can make a name read as another.
    .replace(/[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF]/g, ' ')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim();
  s = Array.from(s).slice(0, TITLE_MAX_CHARS).join('');
  while (Buffer.byteLength(s, 'utf8') > TITLE_MAX_BYTES) s = Array.from(s).slice(0, -1).join('');
  s = s.replace(/^[\s.]+|[\s.]+$/g, '');
  // CON, NUL, COM1 and friends are devices on Windows, with or without an extension.
  if (RESERVED.test(s.split('.')[0].trim())) s = `Draft ${s}`;
  return s || 'Draft';
}

/** "2026-11-28 Title.md", or "2026-11-28 Title (2).md" for the second one. */
export function draftFileName(day, title, n = 1) {
  return `${day} ${safeFileTitle(title)}${n > 1 ? ` (${n})` : ''}.md`;
}
