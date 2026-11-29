// Starters: the catalog of premade pieces for common kinds of work (chasing money, a weekly
// update, lead follow-ups and so on). One JSON file per starter in config/starters. A starter is
// data, never code: a kind of work, plus the List, Routine or Note that fits it.
//
// The owner never sees the word "starter" and never browses this catalog. Plain rules pick from
// it when the event log earns a piece, or when the owner asks Chief for one. Saying yes copies
// the starter into the company; after that the piece is the owner's and this file no longer
// matters to it.
//
// A starter can never carry a tool, an action, a switch or anything that runs. The checks below
// refuse any field they do not know, so adding one to a file stops the server at start.
//
// (The code already uses "template" for the company type, blank or High Signal. These are a
// different thing, hence the different name.)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const DEFAULT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'config', 'starters');

export const SHAPES = Object.freeze(['list', 'routine', 'note']);
export const COLUMN_KINDS = Object.freeze(['text', 'yes_no', 'date', 'number', 'pick_one']);
export const ROUTINE_EVERY = Object.freeze(['day', 'week', 'month']);
/** Kinds of work the app already owns. A starter may not take their key. */
export const RESERVED_KEYS = Object.freeze(['general', 'applicant_review']);
/** Every starter is listed for Chief on each Load Map run, so the catalog stays small. */
export const MAX_STARTERS = 30;
export const MAX_COLUMNS = 6;

export class StarterError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StarterError';
  }
}

// ---- one starter -----------------------------------------------------------------------------

// Starter text is shown to the owner and passed to agents as data. Nothing in it may look like
// markup, a link, a formula or a placeholder, and people read it, so no em or en dashes either.
// Links of any kind count: a scheme ("javascript:", "ftp:"), "//", a markdown link "](", or
// anything shaped like a domain ("example.com"). "e.g." and "3.5" still pass.
// Square brackets alone are fine: "[check]" is the marker drafts use for anything unverified.
const UNSAFE = /[<>`{}\u0000-\u001F\u007F–—]|\]\(|\b[a-z][a-z0-9+.-]*:(?!\s|$)|\/\/|&[a-z#0-9]+;|\b[a-z0-9-]+\.(?:[a-z]{2,})\b|www\./i;
const FORMULA_START = /^[=+\-@]/;

const plain = (min, max) => z.string().min(min).max(max)
  .refine((s) => s === s.trim(), 'has a space at the start or end')
  .refine((s) => !UNSAFE.test(s), 'has a character or link that is not allowed (plain words only, no dashes)')
  .refine((s) => !FORMULA_START.test(s), 'cannot start with =, +, - or @');

// Chief's line for an offer. The only placeholder is {count}, filled by the guide engine.
const say = z.string().min(10).max(240)
  .refine((s) => s === s.trim(), 'has a space at the start or end')
  .refine((s) => !UNSAFE.test(s.replaceAll('{count}', '')), 'has a character that is not allowed (the only placeholder is {count})')
  .refine((s) => !/!/.test(s), 'Chief does not use exclamation marks');

const lower = (schema) => schema.refine((s) => s === s.toLowerCase(), 'must be lower case');

const column = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,23}$/, 'must be lower_snake_case, at most 24 characters'),
  label: plain(1, 24),
  kind: z.enum(COLUMN_KINDS),
  options: z.array(plain(1, 24)).min(2).max(8).optional(),
}).superRefine((c, ctx) => {
  if (c.kind === 'pick_one' && !c.options) ctx.addIssue({ code: 'custom', message: 'a pick_one column needs options' });
  if (c.kind !== 'pick_one' && c.options) ctx.addIssue({ code: 'custom', message: 'only a pick_one column has options' });
  if (c.options && new Set(c.options.map((o) => o.toLowerCase())).size !== c.options.length) {
    ctx.addIssue({ code: 'custom', message: 'options repeat' });
  }
});

const list = z.strictObject({
  name: plain(2, 40),
  purpose: plain(4, 80),
  // true = only the owner sees it. No agent is ever given its rows (a list about people being
  // judged, such as job candidates).
  owner_only: z.boolean(),
  say,
  columns: z.array(column).min(1).max(MAX_COLUMNS),
}).superRefine((l, ctx) => {
  const keys = l.columns.map((c) => c.key);
  const labels = l.columns.map((c) => c.label.toLowerCase());
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: 'custom', path: ['columns'], message: 'two columns share a key' });
  if (new Set(labels).size !== labels.length) ctx.addIssue({ code: 'custom', path: ['columns'], message: 'two columns share a label' });
});

const routine = z.strictObject({
  name: plain(2, 40),
  purpose: plain(4, 80),
  every: z.enum(ROUTINE_EVERY),
  say,
});

// A Note starts with the owner's own corrections, so a starter only names it.
const note = z.strictObject({
  name: plain(2, 40),
  purpose: plain(4, 80),
  say,
});

// Starting points for the five brief fields. Chief still drafts the brief and the owner confirms it.
const brief = z.strictObject({
  goal: plain(4, 300),
  done_looks_like: plain(4, 300),
  limits: plain(4, 300),
  check_in: plain(4, 300),
  access_needed: plain(2, 300),
});

const word = z.string().regex(/^[a-z0-9][a-z0-9 -]{1,29}$/, 'must be 2 to 30 lower case letters, digits, spaces or hyphens')
  .refine((s) => s === s.trim() && !/\s{2,}/.test(s), 'has extra spaces');

const starter = z.strictObject({
  // The key is also the kind of work's key (task_type.key) in every company that uses it.
  key: z.string().regex(/^[a-z][a-z0-9_]{1,39}$/, 'must be lower_snake_case, 2 to 40 characters'),
  // Raised when a file changes, so a piece records which version it was copied from.
  version: z.int().min(1),
  // Read in sentences like "6 payment reminder tasks": a short singular noun phrase, lower case.
  label: lower(plain(2, 60)),
  // One line that tells Chief what this kind of work covers.
  about: plain(10, 200),
  // Plain words that often mean this kind of work. Chief reads them as hints; test mode matches on them.
  words: z.array(word).min(1).max(12),
  brief,
  list: list.optional(),
  routine: routine.optional(),
  note: note.optional(),
}).superRefine((s, ctx) => {
  if (!SHAPES.some((shape) => s[shape])) ctx.addIssue({ code: 'custom', message: 'needs at least one of list, routine or note' });
  if (RESERVED_KEYS.includes(s.key)) ctx.addIssue({ code: 'custom', path: ['key'], message: `"${s.key}" is taken by a built-in kind of work` });
});

function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze(v[k]);
  }
  return v;
}

const where = (issue) => (issue.path?.length
  ? issue.path.map((p, i) => (typeof p === 'number' ? `[${p}]` : (i ? '.' : '') + String(p))).join('')
  : '');

/**
 * Checks one starter. `file` is its file name, used in messages and to check the key matches.
 * -> the starter, frozen. Throws StarterError naming the file and the field.
 */
export function parseStarter(raw, { file = null } = {}) {
  const name = file || 'starter';
  const r = starter.safeParse(raw);
  if (!r.success) {
    const first = r.error.issues[0];
    const at = where(first);
    // "expected string, received undefined" is a field that is not there. Say that.
    const what = /received undefined/.test(first.message) ? 'is missing' : first.message;
    throw new StarterError(`Starter ${name}: ${at ? `${at}: ` : ''}${what}.`.replace(/\.\.$/, '.'));
  }
  if (file && r.data.key !== path.basename(file, '.json')) {
    throw new StarterError(`Starter ${name}: key "${r.data.key}" must match the file name.`);
  }
  return deepFreeze(r.data);
}

// ---- the catalog -----------------------------------------------------------------------------

const normWord = (w) => String(w).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Reads every .json file in `dir` (other files are ignored), in file name order, and checks the
 * rules that span files: at most MAX_STARTERS, no two starters share a label or a word.
 * -> { list: [starter], byKey: Map }. Throws StarterError on the first problem.
 */
export function loadStarters(dir = DEFAULT_DIR) {
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    throw new StarterError('The starters folder (config/starters) is missing or cannot be read.');
  }
  const files = names.filter((d) => d.isFile() && d.name.endsWith('.json')).map((d) => d.name).sort();
  if (files.length > MAX_STARTERS) {
    throw new StarterError(`There are ${files.length} starters. The most allowed is ${MAX_STARTERS}.`);
  }
  const list = [];
  const labels = new Map();
  const words = new Map();
  for (const file of files) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    } catch {
      throw new StarterError(`Starter ${file}: the file is not valid JSON.`);
    }
    const s = parseStarter(raw, { file });
    if (labels.has(s.label)) {
      throw new StarterError(`Starter ${file}: the label "${s.label}" is already used by ${labels.get(s.label)}.`);
    }
    labels.set(s.label, file);
    const own = new Set();
    for (const w of s.words) {
      const n = normWord(w);
      if (own.has(n)) throw new StarterError(`Starter ${file}: the word "${w}" is listed twice.`);
      own.add(n);
      if (words.has(n)) throw new StarterError(`Starter ${file}: the word "${w}" is already used by ${words.get(n)}.`);
      words.set(n, file);
    }
    list.push(s);
  }
  return deepFreeze({ list, byKey: new Map(list.map((s) => [s.key, s])) });
}

let cached = null;

/** The catalog in config/starters. Read and checked once per process; a bad file throws. */
export function starters() {
  if (!cached) cached = loadStarters();
  return cached;
}

/** For tests: forget the cached catalog, or put one in its place. */
export function _setStarters(catalog = null) {
  cached = catalog;
}

/** The starter with this key, or null. */
export function starterFor(key, catalog = starters()) {
  return (typeof key === 'string' && catalog.byKey.get(key)) || null;
}

/** What Chief is told about each common kind of work when it labels the owner's work. */
export function starterKinds(catalog = starters()) {
  return catalog.list.map(({ key, label, about, words }) => ({ key, label, about, words: [...words] }));
}

/**
 * The starter whose words appear in the text, or null. Whole words only, and the longest match
 * wins ("pay suppliers" beats "suppliers"). No model call. In real runs Chief does the labelling;
 * this is for test mode and for tests.
 */
export function starterForText(text, catalog = starters()) {
  const hay = ` ${normWord(text)} `;
  let best = null;
  for (const s of catalog.list) {
    for (const w of s.words) {
      const needle = normWord(w);
      if (needle && hay.includes(` ${needle} `) && (!best || needle.length > best.length)) {
        best = { starter: s, length: needle.length };
      }
    }
  }
  return best?.starter || null;
}
