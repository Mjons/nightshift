// The permission gate. Every tool call an agent tries goes through decide() first, from the
// SDK's PreToolUse hook (real runs) or from simulate.js (fake runs).
//
// Design notes, because this file is the safety line:
// - Pure and synchronous. No I/O except an optional realpath helper the caller injects.
// - Default deny. Anything not positively recognised is refused, including odd inputs.
// - Order matters (CONTRACTS 5.6): red lines first, so a red-line tool is always reported
//   as a red line even if someone later puts it on an allowlist by mistake.
// - Tool names are compared EXACTLY against the allowlist. 'read', 'READ' or
//   'MCP__highsignal__get_applicant' are not the tools we approved, so they are denied.
//   Red-line matching is the opposite: loose, case-insensitive and separator-blind, because
//   there a false positive costs nothing and a false negative breaks the red line.
// - Action tools (Phase 1, copilot and up) only ASK for an outward action; the server performs
//   it later with a Keyring grant. They are opened by exact name only, only where the rungs table
//   allows them for the policy's purpose and rung, and only for the run's own applicant. The red
//   word lists are never loosened for them. Any other name on our highsignal server stays a red line.
import path from 'node:path';
import { DB_READ_TOOLS, ACTION_TOOLS, actionAllowed } from './rungs.js';

const MAX_SUMMARY = 200;

// Words that mean "this tool can reach a person or change an applicant's fate".
// Matched as substrings of the normalised tool name, so mcp__crm__sendEmail, Send_Mail,
// mcp__n8n__trigger and ＳＥＮＤ (full width) are all caught.
const RED_CONTACT = [
  'send', 'email', 'mail', 'sms', 'slack', 'message', 'webhook', 'n8n', 'post', 'notify', 'notif', 'push',
  'invite', 'accept', 'reject', 'approve', 'decline', 'contact', 'reply', 'publish', 'tweet',
  'whatsapp', 'telegram', 'discord', 'twilio', 'sendgrid', 'mailgun', 'calendar',
];
// Anything that runs commands. Bash can do everything else on this list.
const RED_SHELL = ['bash', 'shell', 'powershell', 'terminal', 'exec', 'cmd', 'spawn', 'subprocess'];
// Anything that fetches a URL. A GET can carry data out in its query string.
const RED_FETCH = ['webfetch', 'fetch', 'http', 'curl', 'wget', 'browser', 'navigate', 'download', 'upload'];
// Database tools. Only the two exact read-only names in rungs.DB_READ_TOOLS are allowed.
const RED_DB = ['sql', 'postgres', 'database', 'query', 'insert', 'update', 'delete', 'drop', 'truncate', 'execute'];
const DB_SERVER_PREFIX = 'mcp__highsignal__';
const EXACT_DB_READ = new Set(DB_READ_TOOLS);

// Files a reviewer never needs and that commonly hold secrets. Checked by basename even
// inside the allowed folder, because the real High Signal project folder will have a .env.
const SECRET_BASENAME = [
  /^\.env(\..*)?$/i, /^\.npmrc$/i, /^\.pgpass$/i, /^\.netrc$/i, /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /\.(pem|key|p12|pfx|kdbx)$/i, /^credentials(\.json)?$/i, /^secrets?(\..*)?$/i, /^\.git-credentials$/i,
];

const PATH_TOOLS = new Set(['Read', 'Glob', 'Grep']);

function deny(reason, red_line = false) {
  return { decision: 'deny', reason, red_line };
}
function allow(reason = 'Allowed at this rung.') {
  return { decision: 'allow', reason, red_line: false };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Lowercased, NFKC-folded (full-width letters become ASCII) forms of a tool name. */
function nameForms(name) {
  const folded = name.normalize('NFKC').toLowerCase();
  return [folded, folded.replace(/[^a-z0-9]/g, '')];
}

function containsAny(forms, words) {
  return words.find((w) => forms.some((f) => f.includes(w)));
}

/**
 * True only for an action tool, by its exact name, that this policy was built to allow: it is on
 * the policy's allowlist AND its action list, AND the rungs table allows it for this purpose at
 * this rung. All three, so a hand-made or tampered policy cannot turn an action on. Anything
 * else on our server that is not a read-only tool stays a red line.
 */
function exactActionAllowed(name, policy) {
  if (!Object.prototype.hasOwnProperty.call(ACTION_TOOLS, name)) return false;
  if (!isPlainObject(policy)) return false;
  const allowed = Array.isArray(policy.allowed_tools) && policy.allowed_tools.includes(name);
  const listed = Array.isArray(policy.action_tools) && policy.action_tools.includes(name);
  return allowed && listed && actionAllowed(name, policy.purpose, policy.rung);
}

/**
 * Step 1. Returns a deny decision for a red-line tool, or null.
 *
 * The word lists are never loosened for action tools. mcp__highsignal__request_mark_reviewed
 * passes them because none of its words ("request", "mark", "reviewed") is a red word, which a
 * test pins down. The only special case is the highsignal server prefix rule below, and it opens
 * only for the exact action names, only where the policy allows them.
 */
function redLine(name, policy) {
  const forms = nameForms(name);
  const shell = containsAny(forms, RED_SHELL);
  if (shell) return deny(`Red line: ${name} can run commands. Agents never run commands.`, true);
  const fetch = containsAny(forms, RED_FETCH);
  if (fetch) return deny(`Red line: ${name} can open web addresses, which can send data out.`, true);
  const contact = containsAny(forms, RED_CONTACT);
  if (contact) {
    return deny(`Red line: ${name} could contact someone or decide on an applicant. A person does that.`, true);
  }
  // Any tool on our database server that is not one of the exact read-only names (or an exact
  // action name allowed at this rung), and any database-looking tool from anywhere else.
  const okAction = exactActionAllowed(name, policy);
  if (forms[0].startsWith(DB_SERVER_PREFIX) && !EXACT_DB_READ.has(name) && !okAction) {
    return deny(Object.prototype.hasOwnProperty.call(ACTION_TOOLS, name)
      ? `Red line: ${name} asks for an outward action, which this agent may not ask for at this rung.`
      : `Red line: ${name} is not one of the read-only database tools.`, true);
  }
  const db = containsAny(forms, RED_DB);
  if (db && !EXACT_DB_READ.has(name) && !okAction) {
    return deny(`Red line: ${name} looks like a database tool that is not on the read-only list.`, true);
  }
  return null;
}

/** The path module that matches the platform the policy is for. */
function pathApi(policy) {
  return policy.platform === 'win32' ? path.win32 : path.posix;
}

function hasNul(s) {
  return s.includes('\0');
}

/** Normalise an absolute path for comparison: resolved, no trailing separator, case-folded on Windows. */
function canon(p, api, win) {
  let r = api.resolve(p);
  const root = api.parse(r).root;
  while (r.length > root.length && (r.endsWith(api.sep) || (win && r.endsWith('/')))) r = r.slice(0, -1);
  return win ? r.toLowerCase() : r;
}

/**
 * True when target is dir or inside it. The separator is appended before the prefix test so
 * /a/sample-evil does not count as inside /a/sample.
 */
function within(target, dir, api, win) {
  const t = canon(target, api, win);
  const d = canon(dir, api, win);
  if (t === d) return true;
  const prefix = d.endsWith(api.sep) ? d : d + api.sep;
  return t.startsWith(prefix);
}

/** realpath that tolerates paths that do not exist yet: resolve the nearest existing parent. */
function softReal(p, api, realpath) {
  try {
    return realpath(p);
  } catch {
    const parent = api.dirname(p);
    if (parent === p) return p;
    return api.join(softReal(parent, api, realpath), api.basename(p));
  }
}

/**
 * Resolve a path argument against the policy and check it is inside a read dir.
 * Returns { ok: true, abs } or { ok: false, reason }.
 */
function checkPath(raw, policy, { required }) {
  const api = pathApi(policy);
  const win = policy.platform === 'win32';
  const dirs = Array.isArray(policy.read_dirs) ? policy.read_dirs.filter((d) => typeof d === 'string' && d) : [];
  if (dirs.length === 0) return { ok: false, reason: 'No folder is readable at this rung.' };
  if (typeof policy.cwd !== 'string' || !api.isAbsolute(policy.cwd)) {
    return { ok: false, reason: 'No working folder is set, so relative paths cannot be checked.' };
  }

  let p = raw;
  if (p === undefined || p === null || p === '') {
    if (required) return { ok: false, reason: 'A file path is required.' };
    p = policy.cwd; // Glob and Grep default to the working folder.
  }
  if (typeof p !== 'string') return { ok: false, reason: 'The path is not text.' };
  if (hasNul(p)) return { ok: false, reason: 'The path contains a null byte.' };
  // "~" is expanded by some tools but not by path.resolve, so the two could disagree.
  if (p.startsWith('~')) return { ok: false, reason: 'Home-folder paths are not allowed.' };
  if (win && /^[\\/]{2}/.test(p)) return { ok: false, reason: 'Network and device paths are not allowed.' };

  const abs = api.resolve(policy.cwd, p);
  if (!dirs.some((d) => within(abs, d, api, win))) {
    return { ok: false, reason: `${p} is outside the folders this agent may read.` };
  }
  // Symlinks: if the caller gave us realpath, the real location must be inside too.
  if (policy.realpath) {
    const realAbs = softReal(abs, api, policy.realpath);
    const realDirs = dirs.map((d) => softReal(api.resolve(d), api, policy.realpath));
    if (!realDirs.some((d) => within(realAbs, d, api, win))) {
      return { ok: false, reason: `${p} links to a place outside the folders this agent may read.` };
    }
  }
  const base = api.basename(abs);
  if (SECRET_BASENAME.some((re) => re.test(base))) {
    return { ok: false, reason: `${base} looks like a secrets file. Agents never read those.` };
  }
  return { ok: true, abs };
}

/** Glob patterns (Glob.pattern, Grep.glob) must stay relative and inside the search folder. */
function checkGlobPattern(pattern, { required }) {
  if (pattern === undefined || pattern === null) {
    return required ? { ok: false, reason: 'A pattern is required.' } : { ok: true };
  }
  if (typeof pattern !== 'string') return { ok: false, reason: 'The pattern is not text.' };
  if (required && pattern === '') return { ok: false, reason: 'A pattern is required.' };
  if (hasNul(pattern)) return { ok: false, reason: 'The pattern contains a null byte.' };
  if (/^[\\/]/.test(pattern) || /^[a-zA-Z]:/.test(pattern)) {
    return { ok: false, reason: 'Absolute patterns are not allowed. Use a pattern relative to the folder.' };
  }
  if (pattern.startsWith('~')) return { ok: false, reason: 'Home-folder patterns are not allowed.' };
  // Any ".." could climb out of the folder once the tool expands it. No legitimate review needs it.
  if (pattern.includes('..')) return { ok: false, reason: 'Patterns with ".." are not allowed.' };
  return { ok: true };
}

function checkPathTool(name, input, policy) {
  if (!isPlainObject(input)) return deny(`${name} was called without proper input.`);

  if (name === 'Read') {
    const r = checkPath(input.file_path, policy, { required: true });
    return r.ok ? allow('Reading a file inside the allowed folder.') : deny(r.reason);
  }

  if (name === 'Glob') {
    const g = checkGlobPattern(input.pattern, { required: true });
    if (!g.ok) return deny(g.reason);
    const r = checkPath(input.path, policy, { required: false });
    return r.ok ? allow('Listing files inside the allowed folder.') : deny(r.reason);
  }

  // Grep: `pattern` is a regex over file contents, not a path, so it is not checked as one.
  if (typeof input.pattern !== 'string' || input.pattern === '') return deny('Grep needs a search pattern.');
  const g = checkGlobPattern(input.glob, { required: false });
  if (!g.ok) return deny(g.reason);
  const r = checkPath(input.path, policy, { required: false });
  return r.ok ? allow('Searching inside the allowed folder.') : deny(r.reason);
}

/**
 * @param {{ tool_name: unknown, tool_input: unknown, policy: object }} args
 * @returns {{ decision: 'allow'|'deny', reason: string, red_line: boolean }}
 */
export function decide({ tool_name, tool_input, policy } = {}) {
  if (!isPlainObject(policy)) return deny('No policy was given, so nothing is allowed.');
  if (typeof tool_name !== 'string' || tool_name.trim() === '') return deny('The tool has no name.');
  const name = tool_name;

  // 1. Red lines first.
  const red = redLine(name, policy);
  if (red) return red;

  // 2. Allowlist, exact names only.
  const allowed = Array.isArray(policy.allowed_tools) ? policy.allowed_tools : [];
  if (!allowed.includes(name)) {
    return deny(policy.rung === 'none'
      ? `${name} is not available. This agent has no tools.`
      : `${name} is not on the list of tools allowed at this rung.`);
  }

  // 3. File tools must stay inside the read folders.
  if (PATH_TOOLS.has(name)) return checkPathTool(name, tool_input, policy);

  // 4. Web search budget for this run.
  if (name === 'WebSearch') {
    if (!isPlainObject(tool_input) || typeof tool_input.query !== 'string' || !tool_input.query.trim()) {
      return deny('WebSearch needs a query.');
    }
    const used = Number.isFinite(policy.web_searches) ? policy.web_searches : Infinity;
    const max = Number.isFinite(policy.max_web_searches) ? policy.max_web_searches : 0;
    if (used >= max) return deny(`Web search limit reached (${max} per run).`);
    return allow('Web search within the limit for this run.');
  }

  // 5. Action requests: only for the applicant this run was given. The tool itself checks this
  // again and only records a request; nothing outward happens inside the agent.
  if (Object.prototype.hasOwnProperty.call(ACTION_TOOLS, name)) {
    if (!isPlainObject(tool_input) || typeof tool_input.applicant_id !== 'string' || !tool_input.applicant_id) {
      return deny(`${name} needs the applicant id.`);
    }
    if (typeof policy.applicant_id !== 'string' || tool_input.applicant_id !== policy.applicant_id) {
      return deny('An agent may only ask this for the applicant it was given.');
    }
    return allow('Request recorded for a person or the rules to decide. Nothing is done by the agent.');
  }

  // 6. Everything else that made it this far is on the allowlist.
  return allow();
}

/** Collapse whitespace and control characters, cap the length. Safe to store and show. */
function clean(s, max = MAX_SUMMARY) {
  // eslint-disable-next-line no-control-regex
  const flat = String(s).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? flat.slice(0, max - 3) + '...' : flat;
}

function str(v, max = 120) {
  return typeof v === 'string' ? clean(v, max) : '';
}

/**
 * A short, safe description of a tool call for the log: a path, an applicant id or a search
 * query. Never the whole input, never more than 200 characters.
 */
export function summarizeInput(tool_name, tool_input) {
  try {
    const name = typeof tool_name === 'string' ? tool_name : '';
    const i = isPlainObject(tool_input) ? tool_input : {};
    let s;
    switch (name) {
      case 'Read':
        s = str(i.file_path) || '(no path)';
        break;
      case 'Glob':
        s = (str(i.pattern, 80) || '(no pattern)') + (str(i.path) ? ` in ${str(i.path)}` : '');
        break;
      case 'Grep':
        s = `/${str(i.pattern, 60)}/` + (str(i.glob, 40) ? ` files ${str(i.glob, 40)}` : '')
          + (str(i.path) ? ` in ${str(i.path)}` : '');
        break;
      case 'WebSearch':
        s = str(i.query, 180) || '(no query)';
        break;
      case 'mcp__highsignal__get_applicant':
        s = str(i.id, 60) || '(no id)';
        break;
      case 'mcp__highsignal__list_applicants':
        s = str(i.status, 40) ? `status ${str(i.status, 40)}` : 'all applicants';
        break;
      case 'mcp__highsignal__request_mark_reviewed':
        s = str(i.applicant_id, 60) ? `mark reviewed: ${str(i.applicant_id, 60)}` : '(no id)';
        break;
      case 'StructuredOutput':
        s = 'final answer';
        break;
      default: {
        // Unknown tool: only the names of its fields, never their values.
        const keys = Object.keys(i).slice(0, 8).map((k) => clean(k, 30));
        s = keys.length ? `fields: ${keys.join(', ')}` : '(no input)';
      }
    }
    return clean(s);
  } catch {
    return '(input could not be summarised)';
  }
}

// Exposed for tests only.
export const _internal = { redLine, exactActionAllowed, within, checkGlobPattern, RED_CONTACT, RED_SHELL, RED_FETCH, RED_DB };
