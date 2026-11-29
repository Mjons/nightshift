// JSON Schemas for the structured answers (CONTRACTS section 4 and P1.3) and a hand-written
// validator for them. No ajv: the shapes are small and fixed, and a hand-written check lets us
// be stricter than JSON Schema where the red line needs it (exactly three rule checks, in order,
// and no extra keys anywhere, so a "recommendation" or "score" can never slip in).
//
// The schemas sent to the SDK stay deliberately simple (no length or count limits, no
// prefixItems) because structured output support for those keywords varies. Lengths and the
// rule order are enforced here instead, after the model answers.

const str = { type: 'string' };

export const BRIEF_FIELDS = ['goal', 'done_looks_like', 'limits', 'check_in', 'access_needed'];
export const RULES = ['revenue', 'role', 'track_record'];
export const STATUSES = ['shown', 'not_shown', 'unclear'];
/** Modules Chief may unlock early when the owner plainly asks (P1.3). */
export const UNLOCK_MODULES = ['load_map', 'drafts', 'roster', 'trust_ladder', 'keyring', 'scoreboard', 'google'];
/**
 * What the model writes when there is no unlock request. A plain string instead of JSON null,
 * because a string enum is the most reliably supported structured output shape. validate()
 * turns it into null, so every caller sees null as the contract says.
 */
export const NO_UNLOCK = 'none';
export const BUCKETS = ['keep', 'hand_off'];
export const LOADMAP_MAX_ITEMS = 8;
export const LOADMAP_TITLE_MAX = 80;
export const GENERAL_DRAFT_MAX = 6000;
const TYPE_KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;

export const SCHEMAS = Object.freeze({
  BriefDraft: {
    type: 'object',
    additionalProperties: false,
    required: ['say', 'matched_answer', ...BRIEF_FIELDS],
    properties: {
      say: str,
      matched_answer: { type: 'boolean' },
      goal: str,
      done_looks_like: str,
      limits: str,
      check_in: str,
      access_needed: str,
    },
  },
  ChatReply: {
    type: 'object',
    additionalProperties: false,
    required: ['reply', 'unlock_request'],
    properties: {
      reply: str,
      unlock_request: { type: 'string', enum: [NO_UNLOCK, ...UNLOCK_MODULES] },
    },
  },
  LoadMapDraft: {
    type: 'object',
    additionalProperties: false,
    required: ['say', 'items'],
    properties: {
      say: str,
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['title', 'detail', 'bucket', 'reason', 'type_key', 'type_label'],
          properties: {
            title: str,
            detail: str,
            bucket: { type: 'string', enum: BUCKETS },
            reason: str,
            type_key: str,
            type_label: str,
          },
        },
      },
    },
  },
  GeneralDraft: {
    type: 'object',
    additionalProperties: false,
    required: ['title', 'summary', 'draft', 'assumptions', 'questions', 'sources'],
    properties: {
      title: str,
      summary: str,
      draft: str,
      assumptions: { type: 'array', items: str },
      questions: { type: 'array', items: str },
      sources: { type: 'array', items: str },
    },
  },
  ApplicantPage: {
    type: 'object',
    additionalProperties: false,
    required: ['applicant_id', 'headline', 'summary', 'rule_checks', 'unverified', 'questions', 'web_checks', 'sources'],
    properties: {
      applicant_id: str,
      headline: str,
      summary: str,
      rule_checks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['rule', 'status', 'evidence', 'note'],
          properties: {
            rule: { type: 'string', enum: RULES },
            status: { type: 'string', enum: STATUSES },
            evidence: str,
            note: str,
          },
        },
      },
      unverified: { type: 'array', items: str },
      questions: { type: 'array', items: str },
      web_checks: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['query', 'finding'],
          properties: { query: str, finding: str },
        },
      },
      sources: { type: 'array', items: str },
    },
  },
});

export const PURPOSE_SCHEMA = Object.freeze({
  chief_brief: 'BriefDraft',
  chief_chat: 'ChatReply',
  chief_loadmap: 'LoadMapDraft',
  applicant_review: 'ApplicantPage',
  general_draft: 'GeneralDraft',
});

const own = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);

export function schemaFor(purpose) {
  const name = own(PURPOSE_SCHEMA, purpose) ? PURPOSE_SCHEMA[purpose] : null;
  return name ? SCHEMAS[name] : null;
}

// Limits the schema does not carry. Generous enough for a real page, small enough that a
// runaway answer cannot flood the inbox.
const MAX_STRING = 4000;
const MAX_SHORT = { say: 400, headline: 300, applicant_id: 100, reply: 3000, rule: 40, status: 20 };
// Per-shape limits, by field name, on top of MAX_SHORT.
// `chars` caps text fields, `items` caps lists.
const LIMITS = {
  LoadMapDraft: {
    chars: { title: LOADMAP_TITLE_MAX, detail: 1000, reason: 400, type_key: 40, type_label: 60, bucket: 20 },
    items: { items: LOADMAP_MAX_ITEMS },
  },
  GeneralDraft: {
    chars: { title: 200, summary: 1500, draft: GENERAL_DRAFT_MAX },
    items: { assumptions: 20, questions: 20, sources: 20 },
  },
  ChatReply: { chars: { unlock_request: 40 }, items: {} },
};
const NO_LIMITS = { chars: {}, items: {} };
const MAX_ITEMS = 25;

function keyOf(at) {
  return at.split('.').pop().replace(/\[\d+\]$/, '');
}

/** Generic check for the subset of JSON Schema used above. Collects every error. */
function check(schema, value, at, errors, limits = NO_LIMITS) {
  switch (schema.type) {
    case 'string': {
      if (typeof value !== 'string') { errors.push(`${at} must be text`); return; }
      const key = keyOf(at);
      const max = limits.chars[key] ?? MAX_SHORT[key] ?? MAX_STRING;
      if (value.length > max) errors.push(`${at} is too long (max ${max} characters)`);
      if (schema.enum && !schema.enum.includes(value)) errors.push(`${at} must be one of ${schema.enum.join(', ')}`);
      return;
    }
    case 'boolean':
      if (typeof value !== 'boolean') errors.push(`${at} must be true or false`);
      return;
    case 'array': {
      if (!Array.isArray(value)) { errors.push(`${at} must be a list`); return; }
      const maxItems = limits.items[keyOf(at)] ?? MAX_ITEMS;
      if (value.length > maxItems) errors.push(`${at} has too many items (max ${maxItems})`);
      value.forEach((v, i) => check(schema.items, v, `${at}[${i}]`, errors, limits));
      return;
    }
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        errors.push(`${at} must be an object`);
        return;
      }
      for (const k of schema.required || []) {
        if (!Object.prototype.hasOwnProperty.call(value, k)) errors.push(`${at}.${k} is missing`);
      }
      for (const k of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(schema.properties, k)) {
          errors.push(`${at}.${k} is not allowed`);
          continue;
        }
        check(schema.properties[k], value[k], `${at}.${k}`, errors, limits);
      }
      return;
    }
    default:
      errors.push(`${at} has an unknown schema type`);
  }
}

/** Copy only what the schema allows, so the stored value has no prototype tricks or extras. */
function pick(schema, value) {
  if (schema.type === 'array') return value.map((v) => pick(schema.items, v));
  if (schema.type === 'object') {
    const out = {};
    for (const k of Object.keys(schema.properties)) out[k] = pick(schema.properties[k], value[k]);
    return out;
  }
  return value;
}

/**
 * @param {string} purpose  a purpose (chief_brief, chief_chat, chief_loadmap, applicant_review,
 *   general_draft) or a shape name (BriefDraft, ChatReply, LoadMapDraft, ApplicantPage, GeneralDraft)
 * @returns {{ ok: boolean, value: object|null, errors: string[] }}
 */
export function validate(purpose, obj) {
  // Own keys only: a purpose such as "__proto__" must not reach Object.prototype.
  const name = own(PURPOSE_SCHEMA, purpose) ? PURPOSE_SCHEMA[purpose] : (own(SCHEMAS, purpose) ? purpose : null);
  if (!name) return { ok: false, value: null, errors: [`unknown purpose ${String(purpose)}`] };
  const schema = SCHEMAS[name];
  const errors = [];
  // ChatReply: null is the contract's "no request". Accept it and the model's "none" alike.
  let candidate = obj;
  if (name === 'ChatReply' && candidate && typeof candidate === 'object' && !Array.isArray(candidate)
    && candidate.unlock_request === null) {
    candidate = { ...candidate, unlock_request: NO_UNLOCK };
  }
  check(schema, candidate, name, errors, LIMITS[name] || NO_LIMITS);
  obj = candidate;

  if (name === 'ApplicantPage' && errors.length === 0) {
    // The red line in data form: three checks, one per rule, in the published order.
    const rules = obj.rule_checks.map((c) => c.rule);
    if (rules.length !== RULES.length || rules.some((r, i) => r !== RULES[i])) {
      errors.push(`ApplicantPage.rule_checks must be exactly ${RULES.join(', ')} in that order`);
    }
    if (!obj.applicant_id.trim()) errors.push('ApplicantPage.applicant_id is empty');
  }
  if (name === 'ChatReply' && errors.length === 0 && !obj.reply.trim()) errors.push('ChatReply.reply is empty');
  if (name === 'BriefDraft' && errors.length === 0) {
    for (const k of BRIEF_FIELDS) if (!obj[k].trim()) errors.push(`BriefDraft.${k} is empty`);
  }
  if (name === 'LoadMapDraft' && errors.length === 0) {
    if (!obj.say.trim()) errors.push('LoadMapDraft.say is empty');
    obj.items.forEach((it, i) => {
      if (!it.title.trim()) errors.push(`LoadMapDraft.items[${i}].title is empty`);
      if (!TYPE_KEY_RE.test(it.type_key)) errors.push(`LoadMapDraft.items[${i}].type_key must be lower_snake_case`);
      if (!it.type_label.trim()) errors.push(`LoadMapDraft.items[${i}].type_label is empty`);
    });
  }
  if (name === 'GeneralDraft' && errors.length === 0) {
    for (const k of ['title', 'summary', 'draft']) if (!obj[k].trim()) errors.push(`GeneralDraft.${k} is empty`);
  }

  if (errors.length) return { ok: false, value: null, errors };
  const value = pick(schema, obj);
  if (name === 'ChatReply' && value.unlock_request === NO_UNLOCK) value.unlock_request = null;
  return { ok: true, value, errors: [] };
}

function snake(s) {
  return String(s || '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    .replace(/^[^a-z]+/, '').slice(0, 40).replace(/_+$/, '');
}

/** Cut text to max characters at a word boundary when there is one near the end. */
function cutWords(s, max) {
  const t = String(s).replace(/\s+/g, ' ').trim();
  if (t.length <= max) return t;
  const head = t.slice(0, max);
  const sp = head.lastIndexOf(' ');
  return (sp > max * 0.6 ? head.slice(0, sp) : head).trim();
}

/**
 * Tidy a Load Map answer before validate(): titles cut to 80 characters, type keys put into
 * lower_snake, at most 8 items, and no item whose title is already on the map (existing) or
 * repeated within the answer. Shapes it does not recognise are left alone for validate() to refuse.
 */
export function normalizeLoadMapDraft(obj, existing = []) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || !Array.isArray(obj.items)) return obj;
  const norm = (t) => String(t || '').normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const seen = new Set((Array.isArray(existing) ? existing : []).map((e) => norm(e && e.title)).filter(Boolean));
  const items = [];
  for (const it of obj.items) {
    if (!it || typeof it !== 'object' || Array.isArray(it)) { items.push(it); continue; }
    const next = { ...it };
    if (typeof next.title === 'string') next.title = cutWords(next.title, LOADMAP_TITLE_MAX);
    if (typeof next.type_key === 'string') next.type_key = snake(next.type_key);
    const key = typeof next.title === 'string' ? norm(next.title) : '';
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    items.push(next);
  }
  return { ...obj, items: items.slice(0, LOADMAP_MAX_ITEMS) };
}

/**
 * Put rule checks into the published order when the model returned all three rules once each
 * but shuffled. Anything else (missing, duplicated, extra) is left alone for validate() to refuse.
 */
export function normalizeApplicantPage(obj) {
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.rule_checks)) return obj;
  const rc = obj.rule_checks;
  if (rc.length !== RULES.length) return obj;
  const byRule = new Map();
  for (const c of rc) {
    if (!c || typeof c !== 'object' || byRule.has(c.rule)) return obj;
    byRule.set(c.rule, c);
  }
  if (!RULES.every((r) => byRule.has(r))) return obj;
  return { ...obj, rule_checks: RULES.map((r) => byRule.get(r)) };
}
