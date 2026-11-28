// Trust rungs: what an agent may touch at each level of trust.
// policyFor() builds the policy object that gate.decide() checks every tool call against.
// It is plain data plus two optional injected helpers (platform, realpath) so the gate stays
// pure and can be tested on Linux with Windows paths.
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

/** Built-in tools that exist at Shadow (SDK `tools` option). */
export const SHADOW_BUILTIN_TOOLS = Object.freeze(['Read', 'Glob', 'Grep', 'WebSearch']);

/** Deny rules handed to the SDK at Shadow, on top of the hook. Belt and braces. */
export const SHADOW_DISALLOWED_TOOLS = Object.freeze([
  'Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'Agent', 'Task',
]);

export const RUNGS = Object.freeze(['none', 'shadow']);

/**
 * @param {'none'|'shadow'} rung
 * @param {object} job  the Job from CONTRACTS 5.2
 * @param {object} [opts]
 * @param {string} [opts.platform]  'win32' or 'linux' etc. Defaults to process.platform.
 * @param {(p: string) => string} [opts.realpath]  resolves symlinks; throws if missing.
 */
export function policyFor(rung, job, opts = {}) {
  const platform = opts.platform || process.platform;
  const base = {
    rung,
    platform,
    realpath: typeof opts.realpath === 'function' ? opts.realpath : undefined,
    allowed_tools: [],
    read_dirs: [],
    cwd: null,
    web_search: false,
    max_web_searches: 0,
    // The worker's hook bumps this after every allowed WebSearch. decide() only reads it.
    web_searches: 0,
  };

  // Rung 'none' (Chief) and anything we do not recognise: no tools at all except the
  // structured answer itself. Unknown rungs fall here on purpose: fail closed.
  if (rung !== 'shadow') {
    return { ...base, rung: rung === 'none' ? 'none' : String(rung), allowed_tools: [STRUCTURED_OUTPUT_TOOL] };
  }

  const input = (job && job.input) || {};
  const api = platform === 'win32' ? path.win32 : path.posix;
  const dir = typeof input.sample_dir === 'string' && input.sample_dir && api.isAbsolute(input.sample_dir)
    ? api.resolve(input.sample_dir)
    : null;

  const webSearch = input.web_search === true;
  const maxSearches = webSearch && Number.isInteger(input.max_web_searches) && input.max_web_searches > 0
    ? input.max_web_searches
    : 0;

  const tools = ['Read', 'Glob', 'Grep'];
  if (webSearch) tools.push('WebSearch');

  return {
    ...base,
    allowed_tools: [...tools, ...DB_READ_TOOLS, STRUCTURED_OUTPUT_TOOL],
    // A missing or relative sample_dir leaves read_dirs empty, so every file read is denied.
    read_dirs: dir ? [dir] : [],
    cwd: dir,
    web_search: webSearch,
    max_web_searches: maxSearches,
  };
}

/*
 * ---------------------------------------------------------------------------------------
 * CO-PILOT (Phase 1, NOT ACTIVE). Kept here so the next rung has an obvious home.
 * At Co-pilot the SDK runs in permissionMode 'default' and canUseTool posts each request
 * that is not pre-approved to Needs You, then waits for the owner's answer. The PreToolUse
 * hook (gate.decide) still runs first, so red lines stay denied no matter what is approved.
 * Nothing calls this yet. policyFor('copilot') falls into the "no tools" branch above.
 * ---------------------------------------------------------------------------------------
 */
export function copilotCanUseToolStub() {
  return async function canUseTool(toolName) {
    return { behavior: 'deny', message: `Co-pilot is not built yet. ${toolName} was not run.` };
  };
}
