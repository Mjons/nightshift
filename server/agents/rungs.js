// Trust rungs: what an agent may touch at each level of trust.
// policyFor() builds the policy object that gate.decide() checks every tool call against, and
// toolsFor() gives the exact tool lists the SDK options are built from. Both read the same
// tables below, so the SDK's allowlist and the gate's allowlist can never drift apart.
// The policy is plain data plus two optional injected helpers (platform, realpath) so the gate
// stays pure and can be tested on Linux with Windows paths.
import path from 'node:path';

/** The only database tools that exist. Exact names, as the SDK reports MCP tools. */
export const DB_READ_TOOLS = Object.freeze([
  'mcp__highsignal__list_applicants',
  'mcp__highsignal__get_applicant',
]);

/**
 * The SDK implements `outputFormat: json_schema` with an internal tool called
 * StructuredOutput that the model calls once to hand back its final answer. Its input is the
 * answer itself and it stays in the process, so every rung must allow it or no structured
 * run could ever finish.
 */
export const STRUCTURED_OUTPUT_TOOL = 'StructuredOutput';

/** Built-in tools that exist for a worker (SDK `tools` option). WebSearch only when it is on. */
export const SHADOW_BUILTIN_TOOLS = Object.freeze(['Read', 'Glob', 'Grep', 'WebSearch']);

/** Deny rules handed to the SDK at every rung, on top of the hook. Belt and braces. */
export const SHADOW_DISALLOWED_TOOLS = Object.freeze([
  'Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'Agent', 'Task',
]);

/** Every rung, lowest first. 'none' is Chief: no tools at all. */
export const RUNGS = Object.freeze(['none', 'shadow', 'copilot', 'solo', 'silent']);
/** Rungs a worker can run at. */
export const WORKER_RUNGS = Object.freeze(['shadow', 'copilot', 'solo', 'silent']);
/** Rungs at which an agent may ASK for an outward action (P1.2). Shadow never can. */
export const ACTION_RUNGS = Object.freeze(['copilot', 'solo', 'silent']);

/** Purposes that are Chief's. They always run at rung 'none', whatever the job says. */
export const CHIEF_PURPOSES = Object.freeze(['chief_brief', 'chief_chat', 'chief_loadmap']);
/** Chief purposes that may search the web (when the job's input says web search is on). */
export const CHIEF_SEARCH_PURPOSES = Object.freeze(['chief_chat']);
/** Purposes a worker runs. */
export const WORKER_PURPOSES = Object.freeze(['applicant_review', 'general_draft']);

/**
 * Outward actions. An action tool never does the thing: it only records a request that the
 * server performs later with a Keyring grant. Each tool is allowed by exact name, for one
 * purpose, at copilot and above. The gate reads this table too, so an action tool that is put on
 * an allowlist anywhere else is still a red line.
 */
export const ACTIONS = Object.freeze({
  mark_reviewed: Object.freeze({
    tool: 'mcp__highsignal__request_mark_reviewed',
    purposes: Object.freeze(['applicant_review']),
    rungs: ACTION_RUNGS,
  }),
});

/** Tool name -> action name, for the gate and the summaries. */
export const ACTION_TOOLS = Object.freeze(
  Object.fromEntries(Object.entries(ACTIONS).map(([action, a]) => [a.tool, action])),
);

/** True when this exact tool name is an action tool allowed for this purpose at this rung. */
export function actionAllowed(toolName, purpose, rung) {
  const action = ACTION_TOOLS[toolName];
  if (!action) return false;
  const a = ACTIONS[action];
  return a.purposes.includes(purpose) && a.rungs.includes(rung);
}

/** The rung a job really runs at. Chief purposes are always 'none'. Anything odd falls to 'none'. */
export function effectiveRung(job) {
  const purpose = job && job.purpose;
  const rung = job && job.rung;
  if (WORKER_PURPOSES.includes(purpose) && WORKER_RUNGS.includes(rung)) return rung;
  return 'none';
}

/**
 * The exact tool lists for a job at a rung. Unknown rungs and unknown purposes get nothing but
 * the structured answer (fail closed).
 * @returns {{ builtins: string[], mcp: string[], actions: string[], allowed: string[] }}
 */
export function toolsFor(rung, job) {
  const none = { builtins: [], mcp: [], actions: [], allowed: [STRUCTURED_OUTPUT_TOOL] };
  const purpose = job && job.purpose;
  const input = (job && job.input) || {};
  // Chief's one tool: web search in chat, only when the company's Web search switch is on.
  // Its other purposes (briefs, the Load Map) stay without tools.
  if (rung === 'none' && CHIEF_SEARCH_PURPOSES.includes(purpose) && input.web_search === true
      && Number.isInteger(input.max_web_searches) && input.max_web_searches > 0) {
    return { builtins: ['WebSearch'], mcp: [], actions: [], allowed: ['WebSearch', STRUCTURED_OUTPUT_TOOL] };
  }
  if (!WORKER_RUNGS.includes(rung) || !WORKER_PURPOSES.includes(purpose)) return none;

  const builtins = SHADOW_BUILTIN_TOOLS.filter((t) => t !== 'WebSearch' || input.web_search === true);
  // The general drafter reads files and searches. It has no database and no action tools.
  const mcp = purpose === 'applicant_review' ? [...DB_READ_TOOLS] : [];
  const actions = Object.values(ACTIONS)
    .filter((a) => a.purposes.includes(purpose) && a.rungs.includes(rung))
    .map((a) => a.tool);
  return { builtins, mcp, actions, allowed: [...builtins, ...mcp, ...actions, STRUCTURED_OUTPUT_TOOL] };
}

/**
 * @param {'none'|'shadow'|'copilot'|'solo'|'silent'} rung
 * @param {object} job  the Job from CONTRACTS 5.2 / P1.3
 * @param {object} [opts]
 * @param {string} [opts.platform]  'win32' or 'linux' etc. Defaults to process.platform.
 * @param {(p: string) => string} [opts.realpath]  resolves symlinks; throws if missing.
 */
export function policyFor(rung, job, opts = {}) {
  const platform = opts.platform || process.platform;
  const purpose = job && typeof job.purpose === 'string' ? job.purpose : null;
  const base = {
    rung,
    purpose,
    platform,
    realpath: typeof opts.realpath === 'function' ? opts.realpath : undefined,
    allowed_tools: [],
    action_tools: [],
    applicant_id: null,
    read_dirs: [],
    cwd: null,
    web_search: false,
    max_web_searches: 0,
    // The worker's hook bumps this after every allowed WebSearch. decide() only reads it.
    web_searches: 0,
  };

  const t = toolsFor(rung, job);
  // Rung 'none' (Chief), unknown rungs and unknown purposes: no tools at all except the
  // structured answer itself. Fail closed.
  if (t.builtins.length === 0 && t.mcp.length === 0 && t.actions.length === 0) {
    return { ...base, rung: rung === 'none' ? 'none' : String(rung), allowed_tools: [...t.allowed] };
  }

  const input = (job && job.input) || {};
  // Chief in chat with web search on: WebSearch within its limit, no files, no folders.
  if (rung === 'none') {
    return { ...base, rung: 'none', allowed_tools: [...t.allowed], web_search: true, max_web_searches: input.max_web_searches };
  }

  const api = platform === 'win32' ? path.win32 : path.posix;
  const dir = typeof input.sample_dir === 'string' && input.sample_dir && api.isAbsolute(input.sample_dir)
    ? api.resolve(input.sample_dir)
    : null;

  const webSearch = t.builtins.includes('WebSearch');
  const maxSearches = webSearch && Number.isInteger(input.max_web_searches) && input.max_web_searches > 0
    ? input.max_web_searches
    : 0;

  return {
    ...base,
    allowed_tools: [...t.allowed],
    action_tools: [...t.actions],
    // The applicant an action request may name. Anything else is refused by the gate.
    applicant_id: purpose === 'applicant_review' && typeof input.applicant_id === 'string' ? input.applicant_id : null,
    // A missing or relative sample_dir leaves read_dirs empty, so every file read is denied.
    read_dirs: dir ? [dir] : [],
    cwd: dir,
    web_search: webSearch,
    max_web_searches: maxSearches,
  };
}

// Co-pilot and up do NOT use permissionMode 'default' + canUseTool (the Phase 0 plan). P1.2:
// every rung stays at dontAsk + allowlist + PreToolUse hook, and an outward action is only ever
// a request the server performs later. So there is no canUseTool anywhere.
