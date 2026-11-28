// AGENTS.md: if the plan login hits its limit, stop and ask. Never switch to an API key on our own.
// These tests pin that down at three levels: Claude Code's environment, the run outcome, and the queue.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb } from './helpers/testdb.js';

const { sdkEnv, isApiKeySource, mapOutcome, buildSdkOptions } = await import('../server/agents/worker.js');

const job = { purpose: 'chief_brief', rung: 'none', agent: { model: 'claude-opus-5-5' }, input: {} };

test('Claude Code never sees API key credentials unless the owner turned key mode on', () => {
  const source = {
    PATH: '/bin', ANTHROPIC_API_KEY: 'k', Anthropic_Auth_Token: 't', CLAUDE_CODE_USE_BEDROCK: '1',
    CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_OAUTH_TOKEN: 'plan-token',
  };
  const plan = sdkEnv(source);
  assert.equal(plan.PATH, '/bin');
  assert.equal(plan.CLAUDE_CODE_OAUTH_TOKEN, 'plan-token', 'the plan login token is not an API key');
  for (const k of ['ANTHROPIC_API_KEY', 'Anthropic_Auth_Token', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX']) {
    assert.equal(k in plan, false, `${k} must be dropped`);
  }
  const keyMode = sdkEnv(source, { allowApiKey: true });
  assert.equal(keyMode.ANTHROPIC_API_KEY, 'k');

  const opts = buildSdkOptions(job, { hook: async () => ({}), systemPrompt: 'x', env: source });
  assert.equal('ANTHROPIC_API_KEY' in opts.env, false);
  assert.notEqual(opts.permissionMode, 'bypassPermissions');
});

test('only oauth and none count as "not an API key"', () => {
  for (const s of ['oauth', 'none', null, undefined, '']) assert.equal(isApiKeySource(s), false);
  for (const s of ['ANTHROPIC_API_KEY', 'apiKeyHelper', '/login managed key', 'user', 'project', 'org', 'temporary']) {
    assert.equal(isApiKeySource(s), true, s);
  }
});

test('a refused key and a plan limit are their own outcomes, not a timeout', () => {
  const refused = mapOutcome({ job, result: null, aborted: true, keyRefused: '/login managed key' });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'api_key_refused');

  const limit = mapOutcome({ job, result: null, aborted: true, planLimit: { resetsAt: 1795000000, overage: false } });
  assert.equal(limit.error.code, 'plan_limit');
  assert.match(limit.error.message, /resets around/);

  const overage = mapOutcome({ job, result: null, aborted: true, planLimit: { resetsAt: null, overage: true } });
  assert.equal(overage.error.code, 'plan_limit');
  assert.match(overage.error.message, /paid extra usage/);
});

test('a plan limit stops the queue and asks, then Retry resumes it', async (t) => {
  const db = await createTestDb();
  process.env.NIGHTSHIFT_SIMULATE = '0';
  const { createApp } = await import('../server/app.js');
  const { setRunner } = await import('../server/flow/runs.js');
  const { queueIdle } = await import('../server/flow/queue.js');
  const { query, closePools } = await import('../server/db/pool.js');

  const usage = { model: 'm', tokens_in: 1, tokens_out: 1, tokens_cache_read: 0, tokens_cache_write: 0, cost_usd: 0.01, web_searches: 0, num_turns: 1, duration_ms: 1 };
  const base = (j) => ({ run_id: j.run_id, simulated: false, text: '', tool_calls: [], api_key_source: 'oauth', usage });
  const page = (id) => ({
    applicant_id: id, headline: 'h', summary: 's',
    rule_checks: ['revenue', 'role', 'track_record'].map((rule) => ({ rule, status: 'unclear', evidence: '', note: '' })),
    unverified: [], questions: [], web_checks: [], sources: ['application record'],
  });
  let limited = true;
  let applicantRuns = 0;
  setRunner(async (j) => {
    if (j.purpose === 'chief_brief') {
      return { ...base(j), ok: true, error: null, structured: { say: 'Here is the brief.', matched_answer: true, goal: 'g', done_looks_like: 'd', limits: 'l', check_in: 'c', access_needed: 'a' } };
    }
    applicantRuns++;
    if (limited) return { ...base(j), ok: false, structured: null, error: { code: 'plan_limit', message: 'The Claude plan hit its usage limit.' } };
    return { ...base(j), ok: true, error: null, structured: page(j.input.applicant_id) };
  });

  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, path, body) => {
    const res = await fetch(origin + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-nightshift': '1', cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  const waitStage = async (stage) => {
    for (let i = 0; i < 100; i++) {
      const s = (await call('GET', '/api/state')).json;
      if (s.stage === stage) return s;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`never reached ${stage}`);
  };

  t.after(async () => {
    setRunner(null);
    await new Promise((r) => server.close(r));
    await closePools();
    await new Promise((r) => setTimeout(r, 250));
    await db.drop();
  });

  assert.equal((await call('POST', '/api/setup', { name: 'Owner', password: 'correct horse' })).status, 201);
  assert.equal((await call('POST', '/api/chief/name', { name: 'Atlas' })).status, 200);
  assert.equal((await call('POST', '/api/chief/message', { text: 'I read every application myself.' })).status, 202);
  const review = await waitStage('brief_review');
  assert.equal((await call('POST', `/api/briefs/${review.brief.id}/confirm`)).status, 200);
  const companyId = review.company.id;
  await queueIdle(companyId);

  // One run hit the wall. The queue stopped there instead of failing all six.
  assert.equal(applicantRuns, 1);
  const states = (await query('select state, count(*)::int as n from task group by state')).rows;
  assert.deepEqual(states, [{ state: 'queued', n: 6 }]);
  const inbox = (await call('GET', '/api/inbox')).json.items.filter((i) => i.state === 'open');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].kind, 'agent_error');
  assert.equal(inbox[0].body.code, 'plan_limit');
  assert.match(inbox[0].body.message, /Nothing was switched to an API key/);

  // The owner waits for the reset and presses Retry.
  limited = false;
  assert.equal((await call('POST', `/api/inbox/${inbox[0].id}/resolve`, { action: 'retry' })).status, 200);
  await queueIdle(companyId);
  const after = (await query('select state, count(*)::int as n from task group by state')).rows;
  assert.deepEqual(after, [{ state: 'needs_you', n: 6 }]);
});
