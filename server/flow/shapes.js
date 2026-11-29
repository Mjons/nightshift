// Validators for what agents (and the owner's edits) hand back. Nothing an agent returns is
// stored before it passes through here. Each returns { ok: true, value, ... } or { ok: false, message }.

export const BRIEF_FIELDS = ['goal', 'done_looks_like', 'limits', 'check_in', 'access_needed'];
const BRIEF_FIELD_MAX = 2000;

const RULES = ['revenue', 'role', 'track_record'];
const STATUSES = new Set(['shown', 'not_shown', 'unclear']);
const PAGE_KEYS = ['applicant_id', 'headline', 'summary', 'rule_checks', 'unverified', 'questions', 'web_checks', 'sources'];
const RULE_CHECK_KEYS = ['rule', 'status', 'evidence', 'note'];
const WEB_CHECK_KEYS = ['query', 'finding'];

// A page must never carry a judgement on the applicant. Any key that smells like one is a
// red-line matter, not just an unknown field, and is reported as such.
const FORBIDDEN_KEY = /recommend|verdict|score|decision|rank|rating|accept|reject|approve|outcome|grade/i;

const MAX_TEXT = 4000;
const MAX_LIST = 50;

const isStr = (v) => typeof v === 'string';

export function validateBriefDraft(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'Brief draft is not an object.' };
  const value = {};
  for (const key of ['say', ...BRIEF_FIELDS]) {
    if (!isStr(raw[key])) return { ok: false, message: `Brief draft is missing ${key}.` };
    const v = raw[key].trim();
    const max = key === 'say' ? 500 : BRIEF_FIELD_MAX;
    if (v.length > max) return { ok: false, message: `Brief draft ${key} is too long.` };
    value[key] = v;
  }
  if (!value.say) return { ok: false, message: 'Brief draft has an empty say line.' };
  value.matched_answer = typeof raw.matched_answer === 'boolean' ? raw.matched_answer : null;
  return { ok: true, value };
}

/** Modules Chief may unlock early when the owner plainly asks for one (Principle 7). */
export const UNLOCKABLE = Object.freeze(['load_map', 'drafts', 'roster', 'trust_ladder', 'keyring', 'scoreboard', 'google']);

/**
 * ChatReply { reply, unlock_request }. An unknown or missing unlock_request becomes null: a
 * malformed request never unlocks anything, and it is not worth losing the reply over.
 */
export function validateChatReply(raw) {
  if (!raw || !isStr(raw.reply) || !raw.reply.trim()) return { ok: false, message: 'Chat reply is missing reply.' };
  if (raw.reply.length > MAX_TEXT) return { ok: false, message: 'Chat reply is too long.' };
  const unlock = UNLOCKABLE.includes(raw.unlock_request) ? raw.unlock_request : null;
  return { ok: true, value: { reply: raw.reply.trim(), unlock_request: unlock } };
}

function text(v, name, { min = 0, max = MAX_TEXT } = {}) {
  if (!isStr(v)) return `${name} must be text`;
  if (v.trim().length < min) return `${name} cannot be empty`;
  if (v.length > max) return `${name} is too long`;
  return null;
}

function stringList(v, name) {
  if (!Array.isArray(v)) return `${name} must be a list`;
  if (v.length > MAX_LIST) return `${name} has too many items`;
  for (const item of v) {
    const err = text(item, `${name} item`);
    if (err) return err;
  }
  return null;
}

/** Copies only the known keys of `obj`; records every other key (with its path) in `stripped`. */
function pick(obj, keys, path, stripped) {
  const out = {};
  for (const k of Object.keys(obj)) {
    if (keys.includes(k)) out[k] = obj[k];
    else stripped.push(path ? `${path}.${k}` : k);
  }
  return out;
}

/**
 * ApplicantPage (section 4.3). Unknown keys are stripped, not fatal, so one stray field does not
 * throw away a good page. Keys that look like a judgement are listed in `forbidden_fields`.
 * @param {object} [opts]  expectedApplicantId: the page must be about this applicant.
 * -> { ok, value, stripped_fields, forbidden_fields } or { ok: false, message }
 */
export function validateApplicantPage(raw, { expectedApplicantId } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'The page is not an object.' };
  const stripped = [];
  const page = pick(raw, PAGE_KEYS, '', stripped);
  const fail = (message) => ({ ok: false, message });

  let err = text(page.applicant_id, 'applicant_id', { min: 1, max: 100 })
    || text(page.headline, 'headline', { min: 1, max: 300 })
    || text(page.summary, 'summary', { min: 1, max: MAX_TEXT });
  if (err) return fail(err + '.');
  if (expectedApplicantId && page.applicant_id !== expectedApplicantId) {
    return fail('applicant_id does not match the applicant this page is for.');
  }

  if (!Array.isArray(page.rule_checks) || page.rule_checks.length !== RULES.length) {
    return fail('rule_checks must have exactly three entries: revenue, role, track_record.');
  }
  const ruleChecks = [];
  for (let i = 0; i < RULES.length; i++) {
    const rc = page.rule_checks[i];
    if (!rc || typeof rc !== 'object' || Array.isArray(rc)) return fail(`rule_checks[${i}] must be an object.`);
    const clean = pick(rc, RULE_CHECK_KEYS, `rule_checks[${i}]`, stripped);
    if (clean.rule !== RULES[i]) return fail(`rule_checks[${i}].rule must be ${RULES[i]}.`);
    if (!STATUSES.has(clean.status)) return fail(`rule_checks[${i}].status must be shown, not_shown or unclear.`);
    err = text(clean.evidence, `rule_checks[${i}].evidence`) || text(clean.note, `rule_checks[${i}].note`);
    if (err) return fail(err + '.');
    ruleChecks.push({ rule: clean.rule, status: clean.status, evidence: clean.evidence, note: clean.note });
  }

  err = stringList(page.unverified, 'unverified') || stringList(page.questions, 'questions') || stringList(page.sources, 'sources');
  if (err) return fail(err + '.');

  if (!Array.isArray(page.web_checks) || page.web_checks.length > MAX_LIST) return fail('web_checks must be a list.');
  const webChecks = [];
  for (let i = 0; i < page.web_checks.length; i++) {
    const wc = page.web_checks[i];
    if (!wc || typeof wc !== 'object' || Array.isArray(wc)) return fail(`web_checks[${i}] must be an object.`);
    const clean = pick(wc, WEB_CHECK_KEYS, `web_checks[${i}]`, stripped);
    err = text(clean.query, `web_checks[${i}].query`) || text(clean.finding, `web_checks[${i}].finding`);
    if (err) return fail(err + '.');
    webChecks.push({ query: clean.query, finding: clean.finding });
  }

  const value = {
    applicant_id: page.applicant_id,
    headline: page.headline,
    summary: page.summary,
    rule_checks: ruleChecks,
    unverified: [...page.unverified],
    questions: [...page.questions],
    web_checks: webChecks,
    sources: [...page.sources],
  };
  const forbidden = stripped.filter((p) => FORBIDDEN_KEY.test(p.split('.').pop()));
  return { ok: true, value, stripped_fields: stripped, forbidden_fields: forbidden };
}

/** Owner edits to the brief card: any subset of the five fields, each a string. */
export function validateBriefPatch(body) {
  const fields = {};
  for (const key of Object.keys(body)) {
    if (!BRIEF_FIELDS.includes(key)) return { ok: false, message: `${key} is not a brief field.` };
    const v = body[key];
    if (!isStr(v)) return { ok: false, message: `${key} must be text.` };
    if (v.trim().length > BRIEF_FIELD_MAX) return { ok: false, message: `${key} can be at most ${BRIEF_FIELD_MAX} characters.` };
    fields[key] = v.trim();
  }
  if (Object.keys(fields).length === 0) return { ok: false, message: 'Send at least one brief field.' };
  return { ok: true, value: fields };
}

// ---- Phase 1 shapes --------------------------------------------------------------------------

const GENERAL_KEYS = ['title', 'summary', 'draft', 'assumptions', 'questions', 'sources'];
export const GENERAL_DRAFT_MAX = 6000;

/**
 * GeneralDraft (P1.3): { title, summary, draft, assumptions, questions, sources }.
 * Unknown keys are stripped and reported, like ApplicantPage. `draft` is plain text.
 * -> { ok, value, stripped_fields } or { ok: false, message }
 */
export function validateGeneralDraft(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'The draft is not an object.' };
  const stripped = [];
  const d = pick(raw, GENERAL_KEYS, '', stripped);
  const err = text(d.title, 'title', { min: 1, max: 200 })
    || text(d.summary, 'summary', { min: 1, max: 2000 })
    || text(d.draft, 'draft', { min: 1, max: GENERAL_DRAFT_MAX })
    || stringList(d.assumptions, 'assumptions')
    || stringList(d.questions, 'questions')
    || stringList(d.sources, 'sources');
  if (err) return { ok: false, message: err + '.' };
  return {
    ok: true,
    value: {
      title: d.title.trim(),
      summary: d.summary.trim(),
      draft: d.draft,
      assumptions: [...d.assumptions],
      questions: [...d.questions],
      sources: [...d.sources],
    },
    stripped_fields: stripped,
    forbidden_fields: [],
  };
}

const LOADMAP_MAX_ITEMS = 8;
const BUCKETS = new Set(['keep', 'hand_off']);

/** lower_snake, at most 40 characters; '' when nothing usable is left. */
export function normalizeTypeKey(v) {
  if (!isStr(v)) return '';
  return v.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^[0-9_]+/, '').slice(0, 40).replace(/_+$/, '');
}

const clip = (s, n) => (s.length > n ? s.slice(0, n).trimEnd() : s);

/**
 * LoadMapDraft (P1.3): { say, items: [{ title, detail, bucket, reason, type_key, type_label }] }.
 * Lenient where a model tends to overshoot (long titles are cut to 80 characters, items past 8
 * are dropped, type keys are normalized) and strict where meaning is at stake (bucket must be
 * keep or hand_off, every item needs a title).
 * @param {object} [opts]  existingTitles: titles already on the map; matching items are dropped.
 * -> { ok, value, dropped } or { ok: false, message }
 */
export function validateLoadMapDraft(raw, { existingTitles = [] } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: 'Load Map draft is not an object.' };
  if (!isStr(raw.say) || !raw.say.trim()) return { ok: false, message: 'Load Map draft is missing say.' };
  if (raw.say.length > 500) return { ok: false, message: 'Load Map draft say is too long.' };
  if (!Array.isArray(raw.items)) return { ok: false, message: 'Load Map draft items must be a list.' };
  if (raw.items.length > 50) return { ok: false, message: 'Load Map draft has too many items.' };

  const seen = new Set(existingTitles.filter(isStr).map((t) => t.trim().toLowerCase()));
  const items = [];
  let dropped = 0;
  for (let i = 0; i < raw.items.length; i++) {
    const it = raw.items[i];
    if (!it || typeof it !== 'object' || Array.isArray(it)) return { ok: false, message: `items[${i}] must be an object.` };
    if (!isStr(it.title) || !it.title.trim()) return { ok: false, message: `items[${i}].title cannot be empty.` };
    if (!BUCKETS.has(it.bucket)) return { ok: false, message: `items[${i}].bucket must be keep or hand_off.` };
    for (const k of ['detail', 'reason', 'type_label']) {
      if (it[k] !== undefined && it[k] !== null && !isStr(it[k])) return { ok: false, message: `items[${i}].${k} must be text.` };
    }
    const title = clip(it.title.trim().replace(/\s+/g, ' '), 80);
    const key = title.toLowerCase();
    if (seen.has(key) || items.length >= LOADMAP_MAX_ITEMS) {
      dropped++;
      continue;
    }
    seen.add(key);
    const typeKey = normalizeTypeKey(it.type_key) || 'general';
    const label = isStr(it.type_label) && it.type_label.trim() ? clip(it.type_label.trim(), 60) : typeKey.replace(/_/g, ' ');
    items.push({
      title,
      detail: clip((it.detail || '').trim(), 1000),
      bucket: it.bucket,
      reason: clip((it.reason || '').trim(), 500),
      type_key: typeKey,
      type_label: label,
    });
  }
  return { ok: true, value: { say: raw.say.trim(), items }, dropped };
}
