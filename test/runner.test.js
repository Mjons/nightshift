// Runner and worker: real forks in simulate mode against the dev sample database, plus pure
// tests of the SDK options, result mapping and output validation.
process.env.NIGHTSHIFT_SIMULATE = '1';
process.env.NIGHTSHIFT_SIMULATE_DELAY_MS = '10';
process.env.NIGHTSHIFT_TEST_ENV_PROBE = '1';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../server/env.js';
import { runJob, childEnv, normalizeResult } from '../server/agents/runner.js';
import {
  buildSdkOptions, makeGateHook, mapOutcome, mergeDenials, sdkEnv, effectiveRung, parseJsonFromText,
} from '../server/agents/worker.js';
import { validate, SCHEMAS, normalizeApplicantPage } from '../server/agents/schemas.js';
import { policyFor } from '../server/agents/rungs.js';
import { buildPrompts, loadPlaybook } from '../server/agents/prompts.js';

const SAMPLE_DIR = path.join(ROOT, 'sample', 'highsignal');
const USAGE_KEYS = ['model', 'tokens_in', 'tokens_out', 'tokens_cache_read', 'tokens_cache_write', 'cost_usd', 'web_searches', 'num_turns', 'duration_ms'];

const chiefAgent = { id: 'a1', name: 'Nova', kind: 'chief', playbook: 'chief', model: 'claude-opus-5-5' };
const readerAgent = { id: 'a2', name: 'Applicant Reader', kind: 'worker', playbook: 'applicant-review', model: 'claude-sonnet-5-5' };
const brief = { goal: 'g', done_looks_like: 'd', limits: 'l', check_in: 'c', access_needed: 'a' };

const jobs = {
  chief_brief: () => ({
    company_id: 'c1', agent: chiefAgent, purpose: 'chief_brief', rung: 'none', max_budget_usd: 0.5, max_turns: 3, timeout_ms: 20_000,
    input: {
      owner_name: 'Michael', chief_name: 'Nova', company_name: 'High Signal', answer: 'I spent the evening reading applications by hand.',
      red_lines: ['No agent accepts, rejects or contacts an applicant.'], day_one_task: { key: 'applicant_review', label: 'Application review prep', description: 'One page per applicant.' },
    },
  }),
  chief_chat: () => ({
    company_id: 'c1', agent: chiefAgent, purpose: 'chief_chat', rung: 'none', max_budget_usd: 0.5, max_turns: 3, timeout_ms: 20_000,
    input: { owner_name: 'Michael', chief_name: 'Nova', company_name: 'High Signal', history: [{ author: 'chief', body: 'Hi.' }], text: 'How is it going?', context: { stage: 'working', inbox_open: 1, brief_goal: 'g' } },
  }),
  applicant_review: (over = {}) => ({
    company_id: 'c1', agent: readerAgent, purpose: 'applicant_review', rung: 'shadow', max_budget_usd: 1, max_turns: 14, timeout_ms: 20_000,
    input: { applicant_id: 'app-1001', applicant_label: 'Ravi Menon, Kiln & Company', brief, sample_dir: SAMPLE_DIR, web_search: true, max_web_searches: 2, ...over },
  }),
};

function assertShape(r) {
  assert.equal(typeof r.ok, 'boolean');
  assert.equal(typeof r.run_id, 'string');
  assert.ok(r.run_id.length > 0);
  assert.equal(typeof r.simulated, 'boolean');
  assert.equal(typeof r.text, 'string');
  assert.ok(Array.isArray(r.tool_calls));
  assert.ok(Array.isArray(r.actions), 'actions is always a list');
  if (!r.ok) assert.deepEqual(r.actions, []);
  for (const k of USAGE_KEYS) assert.ok(k in r.usage, `usage.${k}`);
  for (const k of USAGE_KEYS.slice(1)) assert.equal(typeof r.usage[k], 'number', `usage.${k}`);
  assert.ok('api_key_source' in r);
  if (r.ok) {
    assert.equal(r.error, null);
    assert.ok(r.structured);
  } else {
    assert.equal(r.structured, null);
    assert.equal(typeof r.error.code, 'string');
    assert.equal(typeof r.error.message, 'string');
  }
  for (const t of r.tool_calls) {
    assert.deepEqual(Object.keys(t).sort(), ['decision', 'input_summary', 'reason', 'red_line', 'tool']);
  }
}

async function run(job) {
  const events = [];
  const r = await runJob(job, { onEvent: (e) => events.push(e) });
  assertShape(r);
  return { r, events };
}

test('applicant_review in simulate mode: real fork, real gate, real sample DB', async () => {
  const { r, events } = await run(jobs.applicant_review());
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.simulated, true);
  assert.equal(r.api_key_source, null);
  assert.equal(r.usage.cost_usd, 0);
  assert.equal(r.usage.tokens_in + r.usage.tokens_out + r.usage.tokens_cache_read + r.usage.tokens_cache_write, 0);
  assert.equal(r.usage.model, 'simulated');
  assert.ok(validate('applicant_review', r.structured).ok);
  assert.equal(r.structured.applicant_id, 'app-1001');
  assert.ok(r.structured.headline.startsWith('[SIMULATED] '));
  assert.deepEqual(r.structured.rule_checks.map((c) => c.rule), ['revenue', 'role', 'track_record']);
  assert.equal(r.structured.rule_checks[0].status, 'shown'); // $3.2M owner

  assert.equal(events[0].type, 'started');
  const tools = events.filter((e) => e.type === 'tool');
  assert.deepEqual(tools.map((t) => t.tool), ['Read', 'mcp__highsignal__get_applicant', 'WebSearch']);
  assert.ok(tools.every((t) => t.decision === 'allow' && t.red_line === false));
  assert.equal(tools[1].input_summary, 'app-1001');
  assert.equal(r.tool_calls.length, 3);
  assert.ok(!JSON.stringify(r).includes('@'), 'no email address leaks into the result');
});

test('each sample applicant produces a valid page', async () => {
  for (const id of ['app-1002', 'app-1003', 'app-1004', 'app-1005', 'app-1006']) {
    const { r } = await run(jobs.applicant_review({ applicant_id: id, web_search: false }));
    assert.equal(r.ok, true, `${id}: ${JSON.stringify(r.error)}`);
    assert.equal(r.structured.applicant_id, id);
    assert.deepEqual(r.structured.web_checks, []);
    assert.ok(!r.tool_calls.some((t) => t.tool === 'WebSearch'));
  }
});

test('chief_brief and chief_chat in simulate mode', async () => {
  const b = await run(jobs.chief_brief());
  assert.equal(b.r.ok, true, JSON.stringify(b.r.error));
  assert.ok(validate('chief_brief', b.r.structured).ok);
  assert.equal(b.r.structured.matched_answer, true);
  assert.ok(b.r.structured.say.startsWith('[SIMULATED] '));
  assert.deepEqual(b.r.tool_calls, []);
  assert.equal(b.events[0].type, 'started');

  const off = jobs.chief_brief();
  off.input.answer = 'I answered support tickets until midnight.';
  const o = await run(off);
  assert.equal(o.r.structured.matched_answer, false);

  const c = await run(jobs.chief_chat());
  assert.equal(c.r.ok, true, JSON.stringify(c.r.error));
  assert.ok(validate('chief_chat', c.r.structured).ok);
  assert.ok(c.r.structured.reply.startsWith('[SIMULATED] '));
});

test('the child never sees the Nightshift DB URLs or session secret; Claude Code never sees the sample DB URL', async () => {
  const { events } = await run(jobs.applicant_review());
  const probe = events.find((e) => e.type === 'env_probe');
  assert.ok(probe, 'env probe arrived');
  assert.deepEqual(probe.present, {
    DATABASE_URL: false,
    ADMIN_DATABASE_URL: false,
    SESSION_SECRET: false,
    SAMPLE_DATABASE_URL: true, // the worker needs it for the read-only tools
    SDK_SAMPLE_DATABASE_URL: false,
    SDK_DATABASE_URL: false,
  });

  const env = childEnv({ DATABASE_URL: 'x', admin_database_url: 'y', SESSION_SECRET: 'z', SAMPLE_DATABASE_URL: 's', PATH: '/bin' });
  assert.equal(env.DATABASE_URL, '');
  assert.equal(env.ADMIN_DATABASE_URL, '');
  assert.equal(env.SESSION_SECRET, '');
  assert.ok(!('admin_database_url' in env));
  assert.equal(env.SAMPLE_DATABASE_URL, 's');
  const se = sdkEnv({ ...env, PGPASSWORD: 'p', HOME: '/h' });
  for (const k of ['DATABASE_URL', 'ADMIN_DATABASE_URL', 'SESSION_SECRET', 'SAMPLE_DATABASE_URL', 'PGPASSWORD']) assert.ok(!(k in se), k);
  assert.equal(se.HOME, '/h');
});

test('timeouts kill the run and come back as code timeout', async () => {
  const t0 = Date.now();
  const a = await run({ ...jobs.applicant_review(), timeout_ms: 1 });
  assert.equal(a.r.ok, false);
  assert.equal(a.r.error.code, 'timeout');

  process.env.NIGHTSHIFT_SIMULATE_DELAY_MS = '5000';
  try {
    const b = await run({ ...jobs.chief_chat(), timeout_ms: 400 });
    assert.equal(b.r.ok, false);
    assert.equal(b.r.error.code, 'timeout');
    assert.ok(b.r.usage.duration_ms >= 300);
  } finally {
    process.env.NIGHTSHIFT_SIMULATE_DELAY_MS = '10';
  }
  assert.ok(Date.now() - t0 < 4000, 'timeouts resolve promptly');
});

test('unknown applicant id: ok false with a clear error, no crash', async () => {
  const { r, events } = await run(jobs.applicant_review({ applicant_id: 'app-9999' }));
  assert.equal(r.ok, false);
  assert.equal(r.error.code, 'sdk');
  assert.match(r.error.message, /app-9999/);
  assert.ok(events.some((e) => e.type === 'tool' && e.tool === 'mcp__highsignal__get_applicant'));
});

test('bad jobs come back as failures, never throws', async () => {
  const { r } = await run({ purpose: 'launch_rockets', rung: 'shadow', input: {}, timeout_ms: 10_000 });
  assert.equal(r.ok, false);
  assert.match(r.error.message, /purpose/);
  const { r: r2 } = await run({ ...jobs.applicant_review({ sample_dir: 'not/absolute' }) });
  // Entry rules cannot be read, but the applicant can: still a page, sources say so.
  assert.equal(r2.ok, true);
  assert.equal(r2.tool_calls[0].decision, 'deny');
  assert.deepEqual(r2.structured.sources, ['application record']);
  // A throwing onEvent does not break the run.
  const r3 = await runJob(jobs.chief_chat(), { onEvent: () => { throw new Error('listener broke'); } });
  assert.equal(r3.ok, true);
});

// ---------- Pure: SDK options (CONTRACTS 5.6) ----------

const fakeDeps = (job) => {
  const policy = policyFor(effectiveRung(job), job);
  const hook = makeGateHook({ policy, onTool: () => {} });
  return { policy, hook, systemPrompt: 'SYS', env: { PATH: '/bin', DATABASE_URL: 'x', SAMPLE_DATABASE_URL: 'y' }, abortController: new AbortController(), buildMcpServer: () => ({ type: 'sdk', name: 'highsignal', marker: true }), stderr: () => {} };
};

function assertCommon(o, deps) {
  assert.equal(o.permissionMode, 'dontAsk');
  assert.notEqual(o.permissionMode, 'bypassPermissions');
  assert.ok(!('allowDangerouslySkipPermissions' in o));
  assert.ok(!('canUseTool' in o));
  assert.deepEqual(o.settingSources, []);
  assert.equal(o.strictMcpConfig, true);
  assert.equal(o.persistSession, false);
  assert.equal(o.hooks.PreToolUse.length, 1);
  assert.equal(o.hooks.PreToolUse[0].onFailure, 'block');
  assert.deepEqual(o.hooks.PreToolUse[0].hooks, [deps.hook]);
  assert.deepEqual(Object.keys(o.hooks), ['PreToolUse']);
  assert.equal(o.outputFormat.type, 'json_schema');
  assert.ok(!('DATABASE_URL' in o.env));
  assert.ok(!('SAMPLE_DATABASE_URL' in o.env));
  assert.equal(o.systemPrompt, 'SYS');
  assert.equal(o.abortController, deps.abortController);
  assert.equal(typeof o.stderr, 'function');
}

test('Shadow SDK options match the contract', () => {
  const job = jobs.applicant_review();
  const deps = fakeDeps(job);
  const o = buildSdkOptions(job, deps);
  assertCommon(o, deps);
  assert.equal(o.model, 'claude-sonnet-5-5');
  assert.equal(o.cwd, SAMPLE_DIR);
  assert.deepEqual(o.tools, ['Read', 'Glob', 'Grep', 'WebSearch']);
  assert.deepEqual(o.allowedTools, ['Read', 'Glob', 'Grep', 'WebSearch', 'mcp__highsignal__list_applicants', 'mcp__highsignal__get_applicant', 'StructuredOutput']);
  assert.deepEqual(o.disallowedTools, ['Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch', 'Agent', 'Task']);
  assert.deepEqual(Object.keys(o.mcpServers), ['highsignal']);
  assert.equal(o.mcpServers.highsignal.marker, true);
  assert.deepEqual(o.outputFormat.schema, SCHEMAS.ApplicantPage);
  assert.equal(o.maxBudgetUsd, 1);
  assert.equal(o.maxTurns, 14);

  const noWeb = jobs.applicant_review({ web_search: false });
  const o2 = buildSdkOptions(noWeb, fakeDeps(noWeb));
  assert.deepEqual(o2.tools, ['Read', 'Glob', 'Grep']);
  assert.ok(!o2.allowedTools.includes('WebSearch'));
});

test('Chief SDK options: no tools, no MCP servers, same hook', () => {
  for (const purpose of ['chief_brief', 'chief_chat']) {
    const job = jobs[purpose]();
    const deps = fakeDeps(job);
    const o = buildSdkOptions(job, deps);
    assertCommon(o, deps);
    assert.deepEqual(o.tools, []);
    assert.ok(!('mcpServers' in o));
    assert.equal(o.model, 'claude-opus-5-5');
    assert.deepEqual(o.outputFormat.schema, purpose === 'chief_brief' ? SCHEMAS.BriefDraft : SCHEMAS.ChatReply);
  }
  // A Chief job that claims a higher rung still runs with no tools.
  const sneaky = { ...jobs.chief_brief(), rung: 'shadow', input: { ...jobs.chief_brief().input, sample_dir: SAMPLE_DIR } };
  const o = buildSdkOptions(sneaky, fakeDeps(sneaky));
  assert.deepEqual(o.tools, []);
  assert.ok(!('mcpServers' in o));
  // Chief's chat with web search on: WebSearch only, still no MCP servers, neutral cwd.
  const web = { ...jobs.chief_chat(), input: { ...jobs.chief_chat().input, web_search: true, max_web_searches: 3 } };
  const ow = buildSdkOptions(web, fakeDeps(web));
  assert.deepEqual(ow.tools, ['WebSearch']);
  assert.ok(ow.allowedTools.includes('WebSearch'));
  assert.ok(ow.disallowedTools.includes('WebFetch'));
  assert.ok(!('mcpServers' in ow));
  assert.equal(ow.cwd, os.tmpdir());
  // The same flags on a brief run give nothing.
  const wb = { ...jobs.chief_brief(), input: { ...jobs.chief_brief().input, web_search: true, max_web_searches: 3 } };
  assert.deepEqual(buildSdkOptions(wb, fakeDeps(wb)).tools, []);
  // Missing budget falls back to a cap, never unlimited.
  const nob = { ...jobs.chief_chat(), max_budget_usd: undefined };
  assert.ok(buildSdkOptions(nob, fakeDeps(nob)).maxBudgetUsd > 0);
});

// ---------- Pure: the hook ----------

test('gate hook: decisions, web search counting, and fail closed on any exception', async () => {
  const job = jobs.applicant_review({ max_web_searches: 1 });
  const policy = policyFor('shadow', job);
  const seen = [];
  const hook = makeGateHook({ policy, onTool: (e) => seen.push(e) });
  const call = (tool_name, tool_input) => hook({ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't' }, 't', { signal: new AbortController().signal });

  let out = await call('WebSearch', { query: 'a' });
  assert.equal(out.hookSpecificOutput.permissionDecision, 'allow');
  assert.equal(out.hookSpecificOutput.hookEventName, 'PreToolUse');
  out = await call('WebSearch', { query: 'b' });
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  out = await call('mcp__mail__send_email', { to: 'x' });
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(seen.at(-1).red_line, true);
  assert.equal(seen.length, 3);

  // A policy that throws when read: the hook must deny, not throw.
  const exploding = new Proxy({}, { get() { throw new Error('boom'); } });
  const bad = makeGateHook({ policy: exploding, onTool: () => {} });
  out = await bad({ hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: 'x' } }, 'id', {});
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  // A throwing reporter does not turn a deny into an allow, nor crash.
  const loud = makeGateHook({ policy, onTool: () => { throw new Error('x'); } });
  out = await loud({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'rm -rf /' } }, 'id', {});
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  out = await loud(undefined, undefined, {});
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
});

test('permission denials from the result are added when the hook did not record them', () => {
  const policy = policyFor('shadow', jobs.applicant_review());
  const decisions = new Map([['t1', 'deny'], ['t2', 'allow']]);
  const out = [];
  mergeDenials([
    { tool_name: 'Bash', tool_use_id: 't1', tool_input: {} },
    { tool_name: 'Read', tool_use_id: 't2', tool_input: { file_path: 'x.md' } },
    { tool_name: 'mcp__x__send_email', tool_use_id: 't3', tool_input: { to: 'a' } },
  ], decisions, policy, (e) => out.push(e));
  assert.deepEqual(out.map((e) => [e.tool, e.decision, e.red_line]), [['Read', 'deny', false], ['mcp__x__send_email', 'deny', true]]);
});

// ---------- Pure: result mapping ----------

const page = {
  applicant_id: 'app-1001', headline: 'h', summary: 's',
  rule_checks: [
    { rule: 'revenue', status: 'shown', evidence: 'e', note: '' },
    { rule: 'role', status: 'not_shown', evidence: '', note: '' },
    { rule: 'track_record', status: 'unclear', evidence: '', note: '' },
  ],
  unverified: [], questions: [], web_checks: [], sources: ['application record'],
};
const resultMsg = (over) => ({
  type: 'result', subtype: 'success', is_error: false, num_turns: 4, duration_ms: 1234, result: '', total_cost_usd: 0.05,
  modelUsage: {
    'claude-sonnet-5-5': { inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 10, cacheCreationInputTokens: 5, webSearchRequests: 1, costUSD: 0.04 },
    'claude-haiku-5-5': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0.01 },
  },
  permission_denials: [], ...over,
});
const outcome = (result, extra = {}) => mapOutcome({ job: jobs.applicant_review(), result, assistantError: null, authError: null, thrown: null, aborted: false, initModel: null, policy: policyFor('shadow', jobs.applicant_review()), ...extra });

test('result mapping: success, fallbacks and every error code', () => {
  let o = outcome(resultMsg({ structured_output: page }));
  assert.equal(o.ok, true);
  assert.deepEqual(o.usage, { model: 'claude-sonnet-5-5', tokens_in: 101, tokens_out: 52, tokens_cache_read: 10, tokens_cache_write: 5, cost_usd: 0.05, web_searches: 1, num_turns: 4, duration_ms: 1234 });

  o = outcome(resultMsg({ result: 'Here it is:\n```json\n' + JSON.stringify(page) + '\n```' }));
  assert.equal(o.ok, true, 'falls back to JSON in the result text');

  const shuffled = { ...page, rule_checks: [page.rule_checks[2], page.rule_checks[0], page.rule_checks[1]] };
  assert.equal(outcome(resultMsg({ structured_output: shuffled })).ok, true, 'rule order is restored');

  o = outcome(resultMsg({ structured_output: { ...page, recommendation: 'accept' } }));
  assert.equal(o.error.code, 'invalid_output');
  assert.match(o.error.message, /recommendation/);
  assert.equal(outcome(resultMsg({ structured_output: { ...page, applicant_id: 'app-1002' } })).error.code, 'invalid_output');
  assert.equal(outcome(resultMsg({})).error.code, 'invalid_output');

  assert.equal(outcome(resultMsg({ subtype: 'error_max_budget_usd', errors: [] })).error.code, 'budget');
  assert.equal(outcome(resultMsg({ subtype: 'error_max_turns', errors: [] })).error.code, 'max_turns');
  assert.equal(outcome(resultMsg({ subtype: 'error_max_structured_output_retries', errors: [] })).error.code, 'invalid_output');
  assert.equal(outcome(resultMsg({ subtype: 'error_during_execution', errors: ['boom'] })).error.code, 'sdk');
  assert.equal(outcome(resultMsg({ is_error: true, result: 'Authentication error' }), { assistantError: 'authentication_failed' }).error.code, 'auth');
  assert.match(outcome(null, { assistantError: 'authentication_failed' }).error.message, /\/login/);
  assert.equal(outcome(null, { assistantError: 'billing_error' }).error.code, 'auth');
  assert.equal(outcome(resultMsg({ is_error: true, result: 'x' }), { assistantError: 'rate_limit' }).error.code, 'rate_limit');
  assert.equal(outcome(null, { thrown: new Error('Not logged in') }).error.code, 'auth');
  assert.equal(outcome(null, { thrown: new Error('spawn ENOENT') }).error.code, 'sdk');
  assert.equal(outcome(null, { aborted: true }).error.code, 'timeout');
  assert.equal(outcome(resultMsg({ is_error: true, result: 'API Error: 500' })).error.code, 'sdk');
});

test('normalizeResult always gives the full shape', () => {
  for (const raw of [undefined, null, 'x', {}, { ok: true }, { ok: true, structured: {}, error: { code: 'weird', message: 'postgres://u:p@h/db failed' } }]) {
    const r = normalizeResult(raw, { run_id: 'r1', simulated: false });
    assertShape(r);
    assert.equal(r.ok, false);
    assert.ok(!r.error.message.includes('u:p@'));
  }
  assert.equal(normalizeResult({ ok: true, structured: { reply: 'x' } }, { run_id: 'r' }).ok, true);
  // The two stop-and-ask codes pass through the runner as they are.
  for (const code of ['api_key_refused', 'plan_limit']) {
    assert.equal(normalizeResult({ ok: false, error: { code, message: 'm' } }, { run_id: 'r' }).error.code, code);
  }
});

// ---------- Pure: validation ----------

test('ApplicantPage validation is strict', () => {
  assert.equal(validate('applicant_review', page).ok, true);
  for (const extra of ['recommendation', 'verdict', 'score', 'decision', 'rank', 'rating', 'fit']) {
    const v = validate('applicant_review', { ...page, [extra]: 'x' });
    assert.equal(v.ok, false, extra);
  }
  const extraInCheck = { ...page, rule_checks: page.rule_checks.map((c, i) => (i === 0 ? { ...c, score: 9 } : c)) };
  assert.equal(validate('applicant_review', extraInCheck).ok, false);
  assert.equal(validate('applicant_review', { ...page, rule_checks: page.rule_checks.slice(0, 2) }).ok, false);
  assert.equal(validate('applicant_review', { ...page, rule_checks: [...page.rule_checks, page.rule_checks[0]] }).ok, false);
  assert.equal(validate('applicant_review', { ...page, rule_checks: [page.rule_checks[1], page.rule_checks[0], page.rule_checks[2]] }).ok, false);
  assert.equal(validate('applicant_review', { ...page, rule_checks: [{ ...page.rule_checks[0], status: 'accept' }, page.rule_checks[1], page.rule_checks[2]] }).ok, false);
  const { questions, ...missing } = page;
  assert.equal(validate('applicant_review', missing).ok, false);
  assert.equal(validate('applicant_review', { ...page, unverified: [1] }).ok, false);
  assert.equal(validate('applicant_review', { ...page, web_checks: [{ query: 'q' }] }).ok, false);
  assert.equal(validate('applicant_review', null).ok, false);
  assert.equal(validate('applicant_review', { ...page, headline: 'x'.repeat(5000) }).ok, false);
  // normalize only reorders a complete, unique set.
  assert.equal(normalizeApplicantPage({ ...page, rule_checks: page.rule_checks.slice(0, 2) }).rule_checks.length, 2);

  // The value returned is a clean copy.
  const v = validate('applicant_review', page);
  assert.notEqual(v.value, page);
  assert.deepEqual(v.value, page);
});

test('BriefDraft and ChatReply validation', () => {
  const b = { say: 's', matched_answer: false, goal: 'g', done_looks_like: 'd', limits: 'l', check_in: 'c', access_needed: 'a' };
  assert.equal(validate('chief_brief', b).ok, true);
  assert.equal(validate('chief_brief', { ...b, matched_answer: 'yes' }).ok, false);
  assert.equal(validate('chief_brief', { ...b, goal: '  ' }).ok, false);
  assert.equal(validate('chief_brief', { ...b, extra: 1 }).ok, false);
  assert.deepEqual(validate('chief_chat', { reply: 'hi', unlock_request: null }).value, { reply: 'hi', unlock_request: null });
  assert.deepEqual(validate('chief_chat', { reply: 'hi', unlock_request: 'none' }).value, { reply: 'hi', unlock_request: null });
  assert.equal(validate('chief_chat', { reply: 'hi', unlock_request: 'keyring' }).value.unlock_request, 'keyring');
  assert.equal(validate('chief_chat', { reply: 'hi' }).ok, false, 'unlock_request is required');
  assert.equal(validate('chief_chat', { reply: '', unlock_request: null }).ok, false);
  assert.equal(validate('chief_chat', { reply: 'hi', unlock_request: 'admin' }).ok, false);
  assert.equal(validate('chief_chat', { reply: 'hi', unlock_request: null, tool: 'x' }).ok, false);
  assert.equal(validate('nope', {}).ok, false);
});

test('prompts: playbook loads, names cannot escape, untrusted text is fenced', () => {
  assert.match(loadPlaybook('applicant-review'), /Never recommend accepting or rejecting/);
  assert.equal(loadPlaybook('../../.env'), loadPlaybook('applicant-review'));
  const p = buildPrompts(jobs.applicant_review());
  assert.match(p.prompt, /app-1001/);
  assert.match(p.prompt, /at most 2 searches/);
  const b = buildPrompts(jobs.chief_brief());
  assert.match(b.prompt, /<owner_answer>/);
  assert.match(b.systemPrompt, /no tools/i);
  assert.ok(!/\u2014/.test(b.systemPrompt + p.systemPrompt), 'no em dashes');
  assert.ok(parseJsonFromText('noise {"reply":"x"} noise').reply === 'x');
  assert.equal(parseJsonFromText('no json here'), null);
});
