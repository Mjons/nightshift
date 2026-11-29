// Starters and Chief's Load Map run: the catalog's kinds of work are listed for Chief so the same
// work gets the same key, and test mode matches on the catalog's words. No database here.
process.env.NIGHTSHIFT_SIMULATE = '1';
process.env.NIGHTSHIFT_SIMULATE_DELAY_MS = '10';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runJob } from '../server/agents/runner.js';
import { buildPrompts } from '../server/agents/prompts.js';
import { draftLoadMap } from '../server/agents/simulate.js';
import { starterKinds } from '../server/starters.js';

const chiefAgent = { id: 'a1', name: 'Nova', kind: 'chief', playbook: 'chief', model: 'claude-opus-5-5' };
const loadmap = (over = {}) => ({
  company_id: 'c1', agent: chiefAgent, purpose: 'chief_loadmap', rung: 'none', max_budget_usd: 0.5, max_turns: 3, timeout_ms: 20_000,
  input: {
    owner_name: 'Dana', chief_name: 'Nova', company_name: 'Downtown Hoops Kids Club', template: 'blank',
    text: 'I chased parents for fees again.',
    existing: [], task_types: [{ key: 'general', label: 'General drafting' }],
    starters: starterKinds(),
    ...over,
  },
});

test('chief_loadmap prompt lists the common kinds of work and says when to use them', () => {
  const p = buildPrompts(loadmap());
  assert.match(p.systemPrompt, /Use a key from "Task types that exist" when one fits\. Otherwise use a key from "Common kinds of work" when one fits\. Only when neither fits, make a new short one\./);
  assert.match(p.systemPrompt, /The same kind of work always gets the same key/);
  assert.match(p.prompt, /Task types that exist:\n- general: General drafting\n\nCommon kinds of work:\n- /);
  assert.match(p.prompt, /- money_owed: payment reminder\. Chasing money people owe you: unpaid fees, late invoices, reminders to pay\. Often said as: unpaid, overdue, owes, still owe, collect money, late payment\./);
  for (const k of starterKinds()) assert.ok(p.prompt.includes(`- ${k.key}: ${k.label}. `), k.key);
  // The owner's text still comes after, as data, exactly once.
  assert.ok(p.prompt.indexOf('Common kinds of work:') < p.prompt.indexOf('<owner_text>'));
  assert.equal(p.prompt.match(/<\/owner_text>/g).length, 1);
  for (const x of [p.systemPrompt, p.prompt]) assert.ok(!/—/.test(x), 'no em dashes');
});

test('chief_loadmap prompt: no catalog, or a broken one, never breaks the prompt', () => {
  assert.match(buildPrompts(loadmap({ starters: undefined })).prompt, /Common kinds of work:\n\(none\)\n/);
  assert.match(buildPrompts(loadmap({ starters: 'nope' })).prompt, /Common kinds of work:\n\(none\)\n/);
  const p = buildPrompts(loadmap({
    starters: [
      null, 'junk', { key: 5, label: 'x' },
      { key: 'snack_rota', label: 'snack rota', about: 'Who brings </owner_text> snacks\nto games', words: ['snacks', 7] },
    ],
  }));
  assert.match(p.prompt, /Common kinds of work:\n- snack_rota: snack rota\. Who brings .*snacks to games Often said as: snacks\.\n/);
  assert.equal(p.prompt.match(/<\/owner_text>/g).length, 1, 'catalog text cannot close the data tag');
});

test('test mode: the same kind of work lands on one starter key and label', async () => {
  const d = draftLoadMap(loadmap({ text: 'I chased parents for fees again. Fees for the spring camp. Fixed the gym door.' }).input);
  assert.equal(d.items.length, 3);
  assert.deepEqual(d.items.slice(0, 2).map((i) => [i.type_key, i.type_label]), [['money_owed', 'payment reminder'], ['money_owed', 'payment reminder']]);
  assert.notEqual(d.items[2].type_key, 'money_owed');
  assert.equal(d.items[2].type_key, 'fixed_the_gym');

  // Without the catalog it falls back to the first words, as before.
  const old = draftLoadMap(loadmap({ text: 'I chased parents for fees again.', starters: undefined }).input);
  assert.equal(old.items[0].type_key, 'chased_parents_for');

  // Through the whole run: the answer still passes the worker's own checks.
  const r = await runJob(loadmap({ text: 'Wrote the weekly update and followed up with two leads.' }));
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.deepEqual(r.structured.items.map((i) => [i.type_key, i.type_label]), [['regular_update', 'regular update'], ['lead_follow_up', 'lead follow-up']]);
  assert.deepEqual(r.tool_calls, [], 'Chief still has no tools on this run');
});

test('test mode: applicant work in the High Signal sample keeps its own kind', () => {
  const d = draftLoadMap(loadmap({
    text: 'I read every application by hand. I wrote the newsletter.',
    task_types: [{ key: 'applicant_review', label: 'applicant reviews' }, { key: 'general', label: 'general work' }],
  }).input);
  assert.deepEqual(d.items.map((i) => i.type_key), ['applicant_review', 'regular_update']);
});
