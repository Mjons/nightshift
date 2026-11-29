// K.2: the connection check against a fake SDK. No Claude login exists where tests run, so every
// outcome is driven here: what Claude Code would report, and what Nightshift makes of it.
import test from 'node:test';
import assert from 'node:assert/strict';

const { runClaudeCheck, mapCheck, credentialFrom, CHECK_MODEL, CHECK_PROMPT } = await import('../server/agents/claude-check.js');

/**
 * A fake sdk.query. `early` init arrives before any prompt (some CLIs), `init` after the prompt.
 * `account` is what accountInfo() answers; `accountNever` makes it hang; `accountError` rejects.
 */
function fakeSdk(o = {}) {
  const calls = { prompts: [], closed: false, options: null, accountAsked: 0 };
  return {
    calls,
    query({ prompt, options }) {
      calls.options = options;
      async function* gen() {
        if (o.early !== undefined) yield { type: 'system', subtype: 'init', apiKeySource: o.early };
        for await (const m of prompt) {
          calls.prompts.push(m);
          yield { type: 'system', subtype: 'init', apiKeySource: o.init ?? 'none' };
          if (o.assistantError) yield { type: 'assistant', error: o.assistantError, message: {} };
          yield o.result ?? { type: 'result', subtype: 'success', is_error: false, result: 'ready', total_cost_usd: 0.0004, num_turns: 1, modelUsage: { [CHECK_MODEL]: { inputTokens: 12, outputTokens: 2 } } };
        }
      }
      const it = gen();
      return Object.assign(it, {
        accountInfo() {
          calls.accountAsked++;
          if (o.accountNever) return new Promise(() => {});
          if (o.accountError) return Promise.reject(new Error(o.accountError));
          return Promise.resolve(o.account ?? {});
        },
        close() { calls.closed = true; },
      });
    },
  };
}

const PLAN = { email: 'owner@example.com', subscriptionType: 'max', tokenSource: 'claude.ai', apiProvider: 'firstParty' };
const run = (sdk, depth = 'light', extra = {}) => runClaudeCheck({ depth }, { sdk, env: { PATH: '/bin' }, ...extra });

test('light: a plan login with an email is connected, and no prompt is ever sent', async () => {
  const sdk = fakeSdk({ account: PLAN });
  const r = await run(sdk);
  assert.equal(r.ok, true);
  assert.equal(r.structured.state, 'connected');
  assert.equal(r.structured.email, 'owner@example.com');
  assert.equal(r.structured.plan, 'max');
  assert.equal(r.structured.source, 'oauth');
  assert.equal(r.structured.cost_usd, 0);
  assert.equal(sdk.calls.prompts.length, 0, 'a light check never lets the prompt speak');
  assert.equal(sdk.calls.closed, true);
  // Same settings as a real run with no tools.
  assert.deepEqual(sdk.calls.options.tools, []);
  assert.deepEqual(sdk.calls.options.settingSources, []);
  assert.equal(sdk.calls.options.persistSession, false);
  assert.equal(sdk.calls.options.model, undefined, 'no model named: nothing is asked');
});

test('light: a plan account with no tokenSource field is connected', async () => {
  const sdk = fakeSdk({ account: { email: 'owner@example.com', subscriptionType: 'max', apiProvider: 'firstParty' } });
  const r = await run(sdk);
  assert.equal(r.structured.state, 'connected');
  assert.equal(r.structured.source, 'oauth');
  assert.equal(credentialFrom({ account: { subscriptionType: 'max', apiKeySource: 'ANTHROPIC_API_KEY' } }).key, true);
});

test('light: no credential is not_signed_in', async () => {
  const sdk = fakeSdk({ account: { tokenSource: 'none', apiProvider: 'firstParty' } });
  const r = await run(sdk);
  assert.equal(r.structured.state, 'not_signed_in');
  assert.equal(r.structured.source, 'none');
  assert.equal(r.structured.email, null);
});

test('light: ANTHROPIC_API_KEY at init is blocked and aborted there', async () => {
  const sdk = fakeSdk({ early: 'ANTHROPIC_API_KEY', account: PLAN, accountNever: true });
  const r = await run(sdk);
  assert.equal(r.structured.state, 'blocked');
  assert.equal(r.structured.source, 'ANTHROPIC_API_KEY');
  assert.equal(sdk.calls.options.abortController.signal.aborted, true);
  assert.equal(sdk.calls.prompts.length, 0);
  assert.match(r.structured.message, /API key/);
});

test('a key in the account info is blocked too, unless API key mode is on', async () => {
  const keyAccount = { apiKeySource: 'ANTHROPIC_API_KEY', tokenSource: 'none', apiProvider: 'firstParty' };
  assert.equal((await run(fakeSdk({ account: keyAccount }))).structured.state, 'blocked');
  const allowed = await run(fakeSdk({ account: keyAccount }), 'light', { allowApiKey: true });
  assert.equal(allowed.structured.state, 'connected');
  // Another provider is not the Claude plan either.
  assert.equal((await run(fakeSdk({ account: { apiProvider: 'bedrock' } }))).structured.state, 'blocked');
});

test('full: answered on the plan login is connected and the cost is reported', async () => {
  const sdk = fakeSdk({ account: PLAN, init: 'none' });
  const r = await run(sdk, 'full');
  assert.equal(r.structured.state, 'connected');
  assert.equal(r.structured.answered, true);
  assert.equal(r.structured.cost_usd, 0.0004);
  assert.equal(r.usage.cost_usd, 0.0004);
  assert.equal(r.usage.model, CHECK_MODEL);
  assert.equal(sdk.calls.options.model, CHECK_MODEL);
  assert.equal(sdk.calls.options.maxTurns, 1);
  assert.equal(sdk.calls.prompts.length, 1);
  assert.equal(sdk.calls.prompts[0].message.content, CHECK_PROMPT);
});

test('full: a key reported at init stops before the answer; a key in the account never asks', async () => {
  const atInit = fakeSdk({ account: PLAN, init: '/login managed key' });
  const r = await run(atInit, 'full');
  assert.equal(r.structured.state, 'blocked');
  assert.equal(r.structured.answered, false);
  assert.equal(r.structured.cost_usd, 0);

  const inAccount = fakeSdk({ account: { apiKeySource: 'ANTHROPIC_API_KEY' } });
  const r2 = await run(inAccount, 'full');
  assert.equal(r2.structured.state, 'blocked');
  assert.equal(inAccount.calls.prompts.length, 0, 'nothing is sent when the account shows a key');
});

test('full: an auth error is not_signed_in; no credential never asks', async () => {
  const sdk = fakeSdk({ account: { ...PLAN, email: undefined }, assistantError: 'authentication_failed', result: { type: 'result', subtype: 'success', is_error: true, result: 'Invalid bearer token' } });
  assert.equal((await run(sdk, 'full')).structured.state, 'not_signed_in');
  const none = fakeSdk({ account: { tokenSource: 'none' } });
  assert.equal((await run(none, 'full')).structured.state, 'not_signed_in');
  assert.equal(none.calls.prompts.length, 0);
});

test('a check that times out is an error, not a missing sign-in', async () => {
  const sdk = fakeSdk({ accountNever: true });
  const r = await run(sdk, 'light', { timeoutMs: 50 });
  assert.equal(r.structured.state, 'error');
  assert.match(r.structured.message, /did not answer in time/);
  assert.equal(sdk.calls.closed, true);
});

test('Claude Code that does not start is an error, so runs are not blocked on a guess', async () => {
  const r = await run(fakeSdk({ accountError: 'spawn ENOENT' }));
  assert.equal(r.structured.state, 'error');
  const thrown = await runClaudeCheck({ depth: 'light' }, { sdk: { query() { throw new Error('boom'); } }, env: {} });
  assert.equal(thrown.structured.state, 'error');
});

test('a plan token without an account email is unknown (does not block)', async () => {
  const r = await run(fakeSdk({ account: { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN' } }));
  assert.equal(r.structured.state, 'unknown');
  assert.equal(r.structured.source, 'oauth');
});

test('credential rules and messages carry no URL or token', () => {
  assert.deepEqual(credentialFrom({ initSource: 'oauth', account: {} }), { source: 'oauth', key: false });
  assert.equal(credentialFrom({ account: { tokenSource: 'ANTHROPIC_AUTH_TOKEN' } }).key, true);
  const m = mapCheck({ depth: 'light', accountError: new Error('connect failed https://user:pw@example.com/x token=abc123') });
  assert.equal(m.state, 'error');
  assert.doesNotMatch(m.message, /https?:|abc123/);
});
