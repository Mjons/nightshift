// The guide engine against a real database: offers, limits, snooze, answers, early unlocks,
// Keyring and Trust Ladder subjects, the boss, the ticker and the routes. Each test makes its
// own company so the one-offer-a-day limit of one test cannot leak into another. The clock only
// moves forward inside this file and is reset at the end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createTestDb } from './helpers/testdb.js';

const DAY = 86_400_000;
const HOUR = 3_600_000;
const TZ = 'America/Toronto';

let db;
let m; // modules, imported after the test database exists
const calls = [];

// Fake accept effects: they record what they were given and change nothing else.
const fake = (name) => async (client, args) => { calls.push({ name, ...args }); };
let FAKE_EFFECTS;

before(async () => {
  db = await createTestDb();
  m = {
    pool: await import('../server/db/pool.js'),
    log: await import('../server/events/log.js'),
    clock: await import('../server/clock.js'),
    engine: await import('../server/guide/engine.js'),
    effects: await import('../server/guide/effects.js'),
    ticker: await import('../server/guide/ticker.js'),
    boss: await import('../server/guide/boss.js'),
    state: await import('../server/guide/state.js'),
    company: await import('../server/flow/company.js'),
    app: await import('../server/app.js'),
    env: await import('../server/env.js'),
  };
  const E = m.effects.EFFECTS;
  FAKE_EFFECTS = {
    load_map: { ...E.load_map, accept: fake('load_map') },
    roster: { ...E.roster, accept: fake('roster') },
    trust_ladder: { ...E.trust_ladder, accept: fake('trust_ladder') },
    keyring: { ...E.keyring, accept: fake('keyring') },
    scoreboard: { ...E.scoreboard },
  };
  m.engine._setEffects(FAKE_EFFECTS);
  // Never let a ticker in this file write to the shared sample database.
  m.ticker.setTickerHooks({ feedSample: async () => 0 });
});

after(async () => {
  m.ticker.stopTicker();
  await m.ticker.tickIdle();
  m.ticker.setTickerHooks(null);
  m.engine._setEffects(null);
  m.clock.setOffset(0);
  await m.pool.closePools();
  await new Promise((r) => setTimeout(r, 250));
  await db.drop();
});

// ---- helpers -------------------------------------------------------------------------------

const q = (text, params) => m.pool.query(text, params);
const now = () => m.clock.now();
// Real time keeps running under the fake offset, so "now plus three days" is checked to the second.
const near = (date, ms) => Math.abs(new Date(date).getTime() - ms) < 2000;

/** Moves the fake clock forward to between 12:00 and 13:00 Toronto time, so day math in a test never straddles midnight. */
function alignNoon() {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(now()));
  const add = ((12 - h + 24) % 24) * HOUR;
  m.clock.advance(add);
}

// The Drafts list (Phase 1.5) sits second in the framework and counts approvals, which most tests
// here make for the Roster and Trust Ladder. It starts unlocked in this file so those tests keep
// judging the five Phase 1 pieces; test/drafts.test.js covers the Drafts offer itself.
async function makeCompany({ startedDaysAgo = 2, drafts = 'unlocked' } = {}) {
  const slug = 'test-' + crypto.randomBytes(4).toString('hex');
  const one = async (sql, params) => (await q(sql, params)).rows[0];
  const company = await one(
    `insert into company (name, slug, timezone) values ('Test Co', $1, $2) returning *`, [slug, TZ]);
  const cid = company.id;
  const owner = await one(`insert into member (company_id, name, role) values ($1, 'Sam', 'owner') returning *`, [cid]);
  const chief = await one(`insert into agent (company_id, kind, name, playbook, model) values ($1, 'chief', 'Nova', 'chief', 'm') returning *`, [cid]);
  const reader = await one(`insert into agent (company_id, kind, name, playbook, model) values ($1, 'worker', 'Applicant Reader', 'applicant-review', 'm') returning *`, [cid]);
  const drafter = await one(`insert into agent (company_id, kind, name, playbook, model) values ($1, 'worker', 'Drafter', 'general-draft', 'm') returning *`, [cid]);
  const ttApp = await one(`insert into task_type (company_id, key, label, playbook) values ($1, 'applicant_review', 'Applicant review', 'applicant-review') returning *`, [cid]);
  const ttGen = await one(`insert into task_type (company_id, key, label, playbook) values ($1, 'general', 'General drafting', 'general-draft') returning *`, [cid]);
  await q(`insert into trust (company_id, agent_id, task_type_id) values ($1, $2, $3), ($1, $4, $5)`,
    [cid, reader.id, ttApp.id, drafter.id, ttGen.id]);
  await q(`insert into module_state (company_id, module, status)
           select $1, m, 'locked' from unnest(array['load_map','roster','trust_ladder','keyring','scoreboard']) m`, [cid]);
  await q(`insert into module_state (company_id, module, status) values ($1, 'drafts', $2)`, [cid, drafts]);
  const thread = await one(`insert into thread (company_id, title) values ($1, 'Chief') returning *`, [cid]);
  const brief = await one(
    `insert into brief (company_id, task_type_id, state, worker_agent_id) values ($1, $2, 'confirmed', $3) returning *`,
    [cid, ttApp.id, reader.id]);
  await m.log.logEvent({ company_id: cid, actor_type: 'member', actor_id: owner.id, kind: 'owner.created', ts: new Date(m.clock.now().getTime() - startedDaysAgo * 86_400_000) });
  return { company, cid, owner, chief, reader, drafter, ttApp, ttGen, thread, brief };
}

const log = (c, kind, details = {}, extra = {}) =>
  m.log.logEvent({ company_id: c.cid, actor_type: 'system', kind, details, ...extra });

async function handOff(c, n, type = 'applicant_review', agentId = c.reader.id) {
  for (let i = 0; i < n; i++) await log(c, 'task.handed_off', { type, agent_id: agentId }, { actor_type: 'member', actor_id: c.owner.id });
}

async function approvals(c, n, agentId = c.reader.id, type = 'applicant_review') {
  for (let i = 0; i < n; i++) {
    await log(c, 'result.approved_untouched', { agent_id: agentId, type }, { actor_type: 'member', actor_id: c.owner.id });
  }
}

async function makeTask(c, label, state = 'needs_you') {
  return (await q(
    `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label, state)
     values ($1, $2, $3, $4, $5, $5, $6) returning *`,
    [c.cid, c.brief.id, c.ttApp.id, c.reader.id, label, state])).rows[0];
}

const evaluate = (c) => m.engine.evaluate(c.company);
const answer = (c, offerId, ans, tweak) =>
  m.engine.answerOffer({ companyId: c.cid, memberId: c.owner.id, offerId, answer: ans, tweak });
const moduleRow = async (c, module) =>
  (await q('select * from module_state where company_id = $1 and module = $2', [c.cid, module])).rows[0];
const events = async (c, kind) =>
  (await q('select * from event where company_id = $1 and kind = $2 order by id', [c.cid, kind])).rows;
const offerRow = async (id) => (await q('select * from offer where id = $1', [id])).rows[0];

// ---- offers --------------------------------------------------------------------------------

test('a roster offer: placeholders, message, event, module offered; one offer at a time', async () => {
  alignNoon();
  const c = await makeCompany();
  await handOff(c, 4);
  assert.equal(await evaluate(c), null, 'four tasks are not enough');
  await handOff(c, 2);
  // A streak for the Trust Ladder holds too; still only one offer may be open.
  await approvals(c, 5);

  const offer = await evaluate(c);
  assert.ok(offer);
  assert.equal(offer.module, 'roster');
  assert.equal(offer.kind, 'specialist');
  assert.equal(offer.say, "That's 6 applicant review tasks. Want a specialist?");
  assert.equal(offer.subject_key, 'roster:applicant_review');
  assert.deepEqual(offer.subject, { type: 'applicant_review', task_type_id: c.ttApp.id, agent_id: c.reader.id, count: 6 });
  assert.equal(offer.status, 'open');
  assert.equal(offer.day, m.clock.dayKey(TZ));
  assert.equal((await moduleRow(c, 'roster')).status, 'offered');

  const { rows: msgs } = await q(`select * from message where company_id = $1 and kind = 'notice'`, [c.cid]);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].author_id, c.chief.id);
  assert.equal(msgs[0].body, offer.say);
  assert.deepEqual(msgs[0].meta, { offer_id: offer.id });
  const made = await events(c, 'offer.made');
  assert.equal(made.length, 1);
  assert.equal(made[0].actor_type, 'agent');
  assert.equal(made[0].actor_id, c.chief.id);
  assert.deepEqual(made[0].details, { module: 'roster', kind: 'specialist', subject_key: 'roster:applicant_review', say: offer.say });

  assert.equal(await evaluate(c), null, 'no second offer while one is open');
  assert.equal((await m.engine.currentOffer(c.cid)).id, offer.id);
  const st = await m.state.guideState(c.company, null, {});
  assert.equal(st.offer.id, offer.id);
  assert.equal(st.offer.cta, 'Name a specialist');
  assert.equal(st.offer.requires_tweak, true);
  assert.equal(st.offer.tweak_fields[0].key, 'name');
  assert.equal(st.modules.roster, 'offered');
  assert.deepEqual(st.next_locked, { module: 'load_map', title: 'Load Map', hint: 'Unlocks the day after your first brief is done.' });
  assert.equal(st.score, null);
  assert.equal(st.boss, null);
  assert.equal(st.boss_available, false);
  assert.equal(st.day, 3, 'makeCompany starts the owner two days back');
});

test('requires_tweak, accept runs the effect, one offer a day, trust ladder rungs', async () => {
  alignNoon();
  const c = await makeCompany();
  await handOff(c, 5);
  await approvals(c, 5);
  const offer = await evaluate(c);
  assert.equal(offer.module, 'roster');

  const status = async (fn) => { try { await fn(); return 200; } catch (e) { return e.status; } };
  assert.equal(await status(() => answer(c, offer.id, 'accepted')), 400, 'accept without a name');
  assert.equal(await status(() => answer(c, offer.id, 'tweaked', {})), 400);
  assert.equal(await status(() => answer(c, offer.id, 'tweaked', { name: '   ' })), 400);
  assert.equal(await status(() => answer(c, offer.id, 'tweaked', { name: 'Rae', boss: true })), 400);
  assert.equal(await status(() => answer(c, offer.id, 'maybe')), 400);
  assert.equal(await status(() => answer(c, crypto.randomUUID(), 'snoozed')), 404);
  assert.equal(calls.length, 0, 'no effect ran for a refused answer');

  await answer(c, offer.id, 'tweaked', { name: ' Rae ' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'roster');
  assert.deepEqual(calls[0].tweak, { name: 'Rae' });
  assert.equal(calls[0].offer.id, offer.id);
  assert.equal(calls[0].company.id, c.cid);
  assert.equal(calls[0].memberId, c.owner.id);
  const o = await offerRow(offer.id);
  assert.equal(o.status, 'answered');
  assert.equal(o.answer, 'tweaked');
  assert.deepEqual(o.tweak, { name: 'Rae' });
  const mod = await moduleRow(c, 'roster');
  assert.equal(mod.status, 'unlocked');
  assert.ok(mod.unlocked_at);
  const changed = (await events(c, 'module.state_changed')).map((e) => e.details);
  assert.deepEqual(changed, [{ module: 'roster', from: 'locked', to: 'offered' }, { module: 'roster', from: 'offered', to: 'unlocked' }]);
  const ans = await events(c, 'offer.answered');
  assert.deepEqual(ans[0].details, { module: 'roster', kind: 'specialist', answer: 'tweaked', tweak: { name: 'Rae' } });
  assert.equal(ans[0].actor_type, 'member');
  assert.equal(await status(() => answer(c, offer.id, 'tweaked', { name: 'Rae' })), 409, 'already answered');

  // The trust streak holds, but today already had its offer.
  assert.equal(await m.engine.currentOffer(c.cid), null);
  assert.equal(await evaluate(c), null);

  m.clock.advance(DAY);
  const promo = await evaluate(c);
  assert.equal(promo.module, 'trust_ladder');
  assert.equal(promo.say, 'Applicant Reader is 5 for 5. Promote to Co-pilot?');
  assert.equal(promo.subject_key, `trust_ladder:${c.reader.id}:applicant_review:shadow`);
  assert.deepEqual(promo.subject, { agent_id: c.reader.id, task_type_id: c.ttApp.id, type: 'applicant_review', from: 'shadow', to: 'copilot' });
  await answer(c, promo.id, 'accepted');
  assert.equal(calls.at(-1).name, 'trust_ladder');
  assert.equal(calls.at(-1).tweak, null);
  assert.equal((await moduleRow(c, 'trust_ladder')).status, 'unlocked');

  // The fake promote changed nothing, so the shadow streak still holds: an accepted subject never comes back.
  m.clock.advance(DAY);
  assert.equal(await evaluate(c), null);

  // A real promotion resets the streak; five more earn the next rung, with its own subject key.
  await q(`update trust set rung = 'copilot' where agent_id = $1`, [c.reader.id]);
  await log(c, 'trust.promoted', { type: 'applicant_review', from: 'shadow', to: 'copilot' }, { subject_type: 'agent', subject_id: c.reader.id, actor_type: 'member', actor_id: c.owner.id });
  await approvals(c, 4);
  assert.equal(await evaluate(c), null, 'four since the promotion');
  await approvals(c, 1);
  const next = await evaluate(c);
  assert.equal(next.say, 'Applicant Reader is 5 for 5. Promote to Solo?');
  assert.equal(next.subject_key, `trust_ladder:${c.reader.id}:applicant_review:copilot`);
  await answer(c, next.id, 'accepted');

  // Never past silent.
  m.clock.advance(DAY);
  await q(`update trust set rung = 'silent' where agent_id = $1`, [c.reader.id]);
  await log(c, 'trust.promoted', { type: 'applicant_review', from: 'solo', to: 'silent' }, { subject_type: 'agent', subject_id: c.reader.id });
  await approvals(c, 6);
  assert.equal(await evaluate(c), null);
});

test('roster never offers for general or for a type that has a specialist', async () => {
  alignNoon();
  const c = await makeCompany();
  await handOff(c, 7, 'general', c.drafter.id);
  assert.equal(await evaluate(c), null);
  await q('update task_type set specialist_agent_id = $2 where id = $1', [c.ttApp.id, c.reader.id]);
  await handOff(c, 5);
  assert.equal(await evaluate(c), null);
  // A new type with its own label is filled in lower case.
  await q(`insert into task_type (company_id, key, label) values ($1, 'member_follow_up', 'Member follow-ups')`, [c.cid]);
  await handOff(c, 5, 'member_follow_up', c.drafter.id);
  const o = await evaluate(c);
  assert.equal(o.say, "That's 5 member follow-ups tasks. Want a specialist?");
  assert.equal(o.subject.agent_id, c.drafter.id);
});

test('next_day and snooze: the Load Map waits a night, and a snooze holds for three days', async () => {
  alignNoon();
  const c = await makeCompany();
  await log(c, 'brief.completed', { tasks: 3 }, { subject_type: 'brief', subject_id: c.brief.id });
  assert.equal(await evaluate(c), null, 'same day as the brief');
  m.clock.advance(DAY);
  const o = await evaluate(c);
  assert.equal(o.module, 'load_map');
  assert.equal(o.say, "I mapped everything that's still on you.");

  const t0 = now();
  await answer(c, o.id, 'snoozed', { ignored: true });
  const row = await offerRow(o.id);
  assert.equal(row.answer, 'snoozed');
  assert.ok(near(row.snoozed_until, t0.getTime() + 3 * DAY), 'three days from the answer');
  const mod = await moduleRow(c, 'load_map');
  assert.equal(mod.status, 'snoozed');
  assert.equal(mod.snoozed_until.getTime(), row.snoozed_until.getTime());
  assert.equal(calls.filter((x) => x.name === 'load_map').length, 0, 'a snooze runs no effect');

  m.clock.advance(DAY);
  assert.equal(await evaluate(c), null, 'one day later');
  m.clock.advance(DAY);
  assert.equal(await evaluate(c), null, 'two days later');
  m.clock.advance(DAY - 60_000);
  assert.equal(await evaluate(c), null, 'a minute short of three days');
  m.clock.advance(2 * 60_000);
  const again = await evaluate(c);
  assert.equal(again?.module, 'load_map', 'back after three days');
  assert.equal((await moduleRow(c, 'load_map')).status, 'offered');
});

test('unlockOnRequest unlocks early, withdraws the offer, and runs only the Load Map effect', async () => {
  alignNoon();
  const c = await makeCompany();
  await log(c, 'brief.completed', {}, { ts: new Date(now().getTime() - DAY) });
  const o = await evaluate(c);
  assert.equal(o.module, 'load_map');
  const before = calls.length;
  const unlock = (module) => m.pool.tx((client) =>
    m.engine.unlockOnRequest(client, { company: c.company, module, memberId: c.owner.id }));

  assert.equal(await unlock('load_map'), true);
  assert.equal((await offerRow(o.id)).status, 'withdrawn');
  assert.equal((await moduleRow(c, 'load_map')).status, 'unlocked');
  assert.equal(calls.length, before + 1);
  assert.equal(calls.at(-1).name, 'load_map');
  assert.equal(calls.at(-1).offer, null);
  assert.deepEqual((await events(c, 'module.requested'))[0].details, { module: 'load_map', via: 'chat' });
  assert.equal(await unlock('load_map'), false, 'already unlocked');

  assert.equal(await unlock('roster'), true);
  assert.equal((await moduleRow(c, 'roster')).status, 'unlocked');
  assert.equal(calls.length, before + 1, 'roster only opens its panel');
  assert.equal(await unlock('coaches'), false, 'not a Phase 1 module');
  // Withdrawn offers still count toward today's limit.
  await handOff(c, 5);
  m.clock.advance(1000);
  assert.equal(await evaluate(c), null);
});

test('keyring offer comes only while the action is blocked', async () => {
  alignNoon();
  const c = await makeCompany();
  const task = await makeTask(c, 'Ada Park');
  const pa = (await q(
    `insert into pending_action (company_id, task_id, agent_id, action, params, state, created_at)
     values ($1, $2, $3, 'mark_reviewed', '{}', 'done', $4) returning *`,
    [c.cid, task.id, c.reader.id, now()])).rows[0];
  await log(c, 'task.blocked_on_access', {
    agent_id: c.reader.id, agent_name: 'Applicant Reader', type: 'applicant_review',
    action: 'mark_reviewed', action_label: 'mark applicants reviewed', scope_label: 'Status only',
  }, { subject_type: 'task', subject_id: task.id });
  assert.equal(await evaluate(c), null, 'the action is no longer blocked');

  await q(`update pending_action set state = 'blocked' where id = $1`, [pa.id]);
  const o = await evaluate(c);
  assert.equal(o.module, 'keyring');
  assert.equal(o.kind, 'access');
  assert.equal(o.say, 'Applicant Reader needs to mark applicants reviewed. Status only, 7 days.');
  assert.equal(o.subject_key, `keyring:${c.reader.id}:mark_reviewed:0`);
  assert.deepEqual(o.subject, {
    agent_id: c.reader.id, task_type_id: c.ttApp.id, type: 'applicant_review', action: 'mark_reviewed',
    action_label: 'mark applicants reviewed', scope_label: 'Status only', days: 7,
  });
  const status = async (fn) => { try { await fn(); return 200; } catch (e) { return e.status; } };
  assert.equal(await status(() => answer(c, o.id, 'tweaked', { days: 45 })), 400);
  await answer(c, o.id, 'tweaked', { days: 14 });
  assert.deepEqual(calls.at(-1).tweak, { days: 14 });
  assert.equal(calls.at(-1).name, 'keyring');
});

// ---- scoreboard and boss -------------------------------------------------------------------

async function earnScoreboard(c) {
  const t = now().getTime();
  for (let d = 7; d >= 1; d--) {
    await log(c, 'session.login', {}, { actor_type: 'member', actor_id: c.owner.id, ts: new Date(t - d * DAY) });
  }
  for (let i = 0; i < 3; i++) {
    const task = await makeTask(c, `Done ${i}`, 'done');
    await log(c, 'task.finished', {}, { actor_type: 'agent', actor_id: c.reader.id, subject_type: 'task', subject_id: task.id, ts: new Date(t - (i + 1) * DAY) });
  }
  const o = await evaluate(c);
  assert.equal(o.module, 'scoreboard');
  await answer(c, o.id, 'accepted');
  return o;
}

test('scoreboard offer, score, and a cleared boss with its report', async () => {
  alignNoon();
  const c = await makeCompany();
  const status = async (fn) => { try { await fn(); return 200; } catch (e) { return e.status; } };
  assert.equal(await status(() => m.boss.startBoss({ companyId: c.cid, memberId: c.owner.id })), 409, 'not available yet');

  const o = await earnScoreboard(c);
  assert.equal(o.say, 'Week one: 3 tasks moved off you so far. Ready for one afternoon offline?');
  let st = await m.state.guideState(c.company, null, {});
  assert.equal(st.modules.scoreboard, 'unlocked');
  assert.equal(st.score.this_week, 3);
  assert.equal(st.score.by_agent[0].name, 'Applicant Reader');
  assert.equal(st.boss_available, true);

  const t0 = now();
  const boss = await m.boss.startBoss({ companyId: c.cid, memberId: c.owner.id });
  assert.equal(boss.state, 'running');
  assert.ok(near(boss.ends_at, t0.getTime() + 4 * HOUR), 'four hours from the start');
  assert.equal((await events(c, 'boss.started'))[0].details.boss_id, boss.id);
  const { rows: go } = await q(`select body from message where company_id = $1 order by created_at desc limit 1`, [c.cid]);
  assert.equal(go[0].body, "Go. I'll keep the list.");
  assert.equal(await status(() => m.boss.startBoss({ companyId: c.cid, memberId: c.owner.id })), 409, 'one at a time');
  st = await m.state.guideState(c.company, null, {});
  assert.equal(st.boss.state, 'running');
  assert.equal(st.boss_available, false);

  // During the afternoon: one task ships, one fails, one waits on access, a Needs You item opens, the owner only signs in.
  m.clock.advance(HOUR);
  const shipped = await makeTask(c, 'Ada Park', 'done');
  await log(c, 'task.finished', {}, { actor_type: 'agent', actor_id: c.reader.id, subject_type: 'task', subject_id: shipped.id });
  const failed = await makeTask(c, 'Bo Chen', 'failed');
  await log(c, 'task.failed', { error: 'timeout' }, { actor_type: 'agent', actor_id: c.reader.id, subject_type: 'task', subject_id: failed.id });
  const blocked = await makeTask(c, 'Cy Diaz', 'needs_you');
  await log(c, 'task.blocked_on_access', { agent_id: c.reader.id, action: 'mark_reviewed', action_label: 'mark applicants reviewed' }, { subject_type: 'task', subject_id: blocked.id });
  const item = await m.pool.tx((client) => m.company.openNeedsYou(client, { companyId: c.cid, kind: 'draft_review', taskId: shipped.id, title: 'Draft page: Ada Park' }));
  await log(c, 'session.login', {}, { actor_type: 'member', actor_id: c.owner.id });

  m.clock.advance(2 * HOUR);
  assert.equal(await m.boss.endDueBosses(c.company), 0, 'not over yet');
  m.clock.advance(HOUR + 60_000);
  assert.equal(await m.boss.endDueBosses(c.company), 1);
  const ended = (await q('select * from boss where id = $1', [boss.id])).rows[0];
  assert.equal(ended.state, 'cleared');
  assert.deepEqual(ended.report.shipped, [{ task_id: shipped.id, label: 'Ada Park' }]);
  assert.deepEqual(ended.report.stalled.map((s) => s.label).sort(), ['Bo Chen', 'Cy Diaz']);
  assert.deepEqual(ended.report.waited, [{ needs_you_id: item.id, title: 'Draft page: Ada Park' }]);
  const be = (await events(c, 'boss.ended'))[0];
  assert.deepEqual(be.details, { boss_id: boss.id, state: 'cleared', shipped: 1, stalled: 2, waited: 1 });
  const { rows: last } = await q(`select body from message where company_id = $1 order by created_at desc limit 1`, [c.cid]);
  assert.equal(last[0].body, 'Afternoon cleared. 1 task shipped, 2 stalled, 1 waiting for you.');

  st = await m.state.guideState(c.company, null, {});
  assert.equal(st.boss.state, 'cleared');
  assert.equal(st.boss_available, false, 'no boss after one is cleared');
});

test('a boss is interrupted by owner activity, and can be ended early', async () => {
  alignNoon();
  const c = await makeCompany();
  await earnScoreboard(c);
  const boss = await m.boss.startBoss({ companyId: c.cid, memberId: c.owner.id });
  m.clock.advance(HOUR);
  await log(c, 'brief.edited', { fields: ['goal'] }, { actor_type: 'member', actor_id: c.owner.id });
  m.clock.advance(3 * HOUR + 1000);
  await m.boss.endDueBosses(c.company);
  assert.equal((await q('select state from boss where id = $1', [boss.id])).rows[0].state, 'interrupted');
  assert.equal((await m.state.guideState(c.company, null, {})).boss_available, true, 'interrupted is not cleared');

  const second = await m.boss.startBoss({ companyId: c.cid, memberId: c.owner.id });
  const early = await m.boss.endBossEarly({ companyId: c.cid, memberId: c.owner.id });
  assert.equal(early.id, second.id);
  assert.equal(early.state, 'ended_early');
  const status = async (fn) => { try { await fn(); return 200; } catch (e) { return e.status; } };
  assert.equal(await status(() => m.boss.endBossEarly({ companyId: c.cid, memberId: c.owner.id })), 409);
});

// ---- ticker --------------------------------------------------------------------------------

test('the ticker starts each local day once, runs the hooks, survives a failing hook, and stops clean', async () => {
  alignNoon();
  const c = await makeCompany();
  const seen = [];
  const rec = (name, ret) => async (company) => { if (company.id === c.cid) seen.push(name); return ret; };
  m.ticker.setTickerHooks({
    askDailyQuestion: rec('ask', true),
    feedSample: rec('feed', 0),
    pollStanding: async (company) => { if (company.id === c.cid) { seen.push('poll'); throw new Error('boom postgres://user:secret@host/db'); } return 0; },
    expireGrants: rec('expire'),
  });
  const errors = [];
  const origError = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    await m.ticker.tickNow();
    await m.ticker.tickNow();
  } finally {
    console.error = origError;
  }
  assert.deepEqual(seen, ['ask', 'feed', 'poll', 'expire', 'poll', 'expire'], 'day jobs once, the rest every tick');
  assert.ok(errors.some((e) => e.includes('standing briefs failed')));
  assert.ok(!errors.some((e) => e.includes('secret')), 'no connection string in the log');
  let days = await events(c, 'day.started');
  assert.equal(days.length, 1);
  assert.deepEqual(days[0].details, { day: m.clock.dayKey(TZ) });

  m.clock.advance(DAY);
  seen.length = 0;
  m.ticker.setTickerHooks({ askDailyQuestion: rec('ask', true), feedSample: rec('feed', 0), pollStanding: rec('poll', 0), expireGrants: rec('expire') });
  // Two calls at once: they do not overlap and the day still starts once.
  await Promise.all([m.ticker.tickNow(), m.ticker.tickNow(), m.ticker.tickNow()]);
  days = await events(c, 'day.started');
  assert.equal(days.length, 2);
  assert.equal(seen.filter((s) => s === 'ask').length, 1);

  // The bus debounce evaluates after an event, without a tick.
  const { bus } = m.log;
  const base = bus.listenerCount('event');
  m.ticker.startTicker();
  m.ticker.startTicker(); // twice is still one listener
  assert.equal(bus.listenerCount('event'), base + 1);
  await m.ticker.tickIdle();
  await new Promise((r) => setTimeout(r, 50));
  await m.ticker.tickIdle();
  await handOff(c, 5);
  const offer = await (async () => {
    for (let i = 0; i < 60; i++) {
      const o = await m.engine.currentOffer(c.cid);
      if (o) return o;
      await new Promise((r) => setTimeout(r, 50));
    }
    return null;
  })();
  assert.equal(offer?.module, 'roster', 'offer made by the debounce');
  m.ticker.stopTicker();
  assert.equal(bus.listenerCount('event'), base, 'listener removed');
  m.ticker.setTickerHooks({ feedSample: async () => 0 });
});

// ---- routes --------------------------------------------------------------------------------

test('routes: offer answer, score lock, boss, state, and the dev clock only when enabled', async () => {
  alignNoon();
  const server = http.createServer(m.app.createApp());
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = null;
  const api = async (method, p, body) => {
    const headers = { 'x-nightshift': '1' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (cookie) headers.cookie = cookie;
    const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json };
  };
  const devFile = path.join(m.env.ROOT, '.devclock.json');
  const hadDevFile = fs.existsSync(devFile);
  const prevDev = process.env.NIGHTSHIFT_DEV_CLOCK;
  try {
    assert.equal((await api('POST', '/api/setup', { name: 'Sam', password: 'correct horse' })).status, 201);
    assert.equal((await api('POST', '/api/chief/name', { name: 'Nova' })).status, 200);
    const { rows: [company] } = await q(`select * from company where slug = 'high-signal'`);
    const { rows: [reader] } = await q(`select * from agent where company_id = $1 and playbook = 'applicant-review'`, [company.id]);

    delete process.env.NIGHTSHIFT_DEV_CLOCK;
    let r = await api('GET', '/api/dev/clock');
    assert.equal(r.status, 404);
    assert.equal(r.body.error, 'not_found');
    assert.equal((await api('POST', '/api/dev/clock', { hours: 1 })).status, 404);

    process.env.NIGHTSHIFT_DEV_CLOCK = '1';
    r = await api('GET', '/api/dev/clock');
    assert.equal(r.status, 200);
    assert.equal(r.body.offset_ms, m.clock.offset());
    assert.equal(r.body.day, m.clock.dayKey(TZ));
    assert.equal((await api('POST', '/api/dev/clock', { hours: 0.1 })).status, 400);
    assert.equal((await api('POST', '/api/dev/clock', { hours: '5' })).status, 400);
    const before = m.clock.offset();
    r = await api('POST', '/api/dev/clock', { hours: 24 });
    assert.equal(r.status, 200);
    assert.equal(r.body.offset_ms, before + 24 * HOUR);
    const { rows: started } = await q(
      `select 1 from event where company_id = $1 and kind = 'day.started' and details->>'day' = $2`, [company.id, r.body.day]);
    assert.equal(started.length, 1, 'the tick ran before the answer');
    delete process.env.NIGHTSHIFT_DEV_CLOCK;

    // An offer answered through the API.
    for (let i = 0; i < 5; i++) {
      await m.log.logEvent({ company_id: company.id, actor_type: 'system', kind: 'task.handed_off', details: { type: 'applicant_review', agent_id: reader.id } });
    }
    await m.engine.evaluate(company);
    const st = (await api('GET', '/api/state')).body;
    assert.equal(st.offer.module, 'roster');
    assert.equal(st.offer.say, "That's 5 applicant review tasks. Want a specialist?");
    assert.equal(st.offer.cta, 'Name a specialist');
    assert.equal(st.modules.roster, 'offered');
    assert.equal(st.day, 2);
    assert.equal(st.dev_clock, false);
    assert.equal(typeof st.now, 'string');
    assert.equal(st.next_locked.module, 'load_map');

    const url = `/api/offers/${st.offer.id}/answer`;
    assert.equal((await api('POST', url, { answer: 'accepted' })).status, 400);
    assert.equal((await api('POST', url, { answer: 'tweaked', tweak: { name: 'x'.repeat(30) } })).status, 400);
    assert.equal((await api('POST', '/api/offers/not-a-uuid/answer', { answer: 'snoozed' })).status, 404);
    assert.deepEqual((await api('POST', url, { answer: 'tweaked', tweak: { name: 'Rae' } })).body, { ok: true });
    assert.equal((await api('POST', url, { answer: 'snoozed' })).status, 409);

    r = await api('GET', '/api/score');
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'locked');
    assert.equal((await api('POST', '/api/boss/start')).status, 409);
    assert.equal((await api('POST', '/api/boss/end')).status, 409);

    await q(`update module_state set status = 'unlocked' where company_id = $1 and module = 'scoreboard'`, [company.id]);
    r = await api('GET', '/api/score');
    assert.equal(r.status, 200);
    assert.equal(r.body.by_day.length, 7);
    r = await api('POST', '/api/boss/start');
    assert.equal(r.status, 200);
    assert.equal(r.body.boss.state, 'running');
    r = await api('POST', '/api/boss/end');
    assert.equal(r.body.boss.state, 'ended_early');
  } finally {
    if (prevDev === undefined) delete process.env.NIGHTSHIFT_DEV_CLOCK;
    else process.env.NIGHTSHIFT_DEV_CLOCK = prevDev;
    if (!hadDevFile && fs.existsSync(devFile)) fs.unlinkSync(devFile);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});


test('no offers on day 1, the Phase 0 sitting', async () => {
  const c = await makeCompany({ startedDaysAgo: 0 });
  await handOff(c, 6);
  assert.equal(await m.engine.evaluate(c.company), null);
  m.clock.advance(86_400_000);
  const o = await m.engine.evaluate(c.company);
  assert.ok(o, 'day 2 gets its first offer');
  m.clock.setOffset(0);
});
