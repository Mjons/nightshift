// JSON Schemas for the three structured answers (CONTRACTS section 4) and a hand-written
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
    required: ['reply'],
    properties: { reply: str },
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
  applicant_review: 'ApplicantPage',
});

export function schemaFor(purpose) {
  const name = PURPOSE_SCHEMA[purpose];
  return name ? SCHEMAS[name] : null;
}

// Limits the schema does not carry. Generous enough for a real page, small enough that a
// runaway answer cannot flood the inbox.
const MAX_STRING = 4000;
const MAX_SHORT = { say: 400, headline: 300, applicant_id: 100, reply: 3000, rule: 40, status: 20 };
const MAX_ITEMS = 25;

/** Generic check for the subset of JSON Schema used above. Collects every error. */
function check(schema, value, at, errors) {
  switch (schema.type) {
    case 'string': {
      if (typeof value !== 'string') { errors.push(`${at} must be text`); return; }
      const key = at.split('.').pop().replace(/\[\d+\]$/, '');
      const max = MAX_SHORT[key] ?? MAX_STRING;
      if (value.length > max) errors.push(`${at} is too long (max ${max} characters)`);
      if (schema.enum && !schema.enum.includes(value)) errors.push(`${at} must be one of ${schema.enum.join(', ')}`);
      return;
    }
    case 'boolean':
      if (typeof value !== 'boolean') errors.push(`${at} must be true or false`);
      return;
    case 'array':
      if (!Array.isArray(value)) { errors.push(`${at} must be a list`); return; }
      if (value.length > MAX_ITEMS) errors.push(`${at} has too many items (max ${MAX_ITEMS})`);
      value.forEach((v, i) => check(schema.items, v, `${at}[${i}]`, errors));
      return;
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
        check(schema.properties[k], value[k], `${at}.${k}`, errors);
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
 * @param {'chief_brief'|'chief_chat'|'applicant_review'|'BriefDraft'|'ChatReply'|'ApplicantPage'} purpose
 * @returns {{ ok: boolean, value: object|null, errors: string[] }}
 */
export function validate(purpose, obj) {
  const name = PURPOSE_SCHEMA[purpose] || (SCHEMAS[purpose] ? purpose : null);
  if (!name) return { ok: false, value: null, errors: [`unknown purpose ${String(purpose)}`] };
  const schema = SCHEMAS[name];
  const errors = [];
  check(schema, obj, name, errors);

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

  if (errors.length) return { ok: false, value: null, errors };
  return { ok: true, value: pick(schema, obj), errors: [] };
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
