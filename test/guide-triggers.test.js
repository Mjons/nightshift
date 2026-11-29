// Pure tests: the framework's trigger rules over hand-made event rows. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchTrigger, fillSay, groupOf, kindsFor, eventKinds, rungName } from '../server/guide/triggers.js';
import { scoreFromRows, shiftDay } from '../server/guide/score.js';
import { validateTweak } from '../server/guide/engine.js';
import { EFFECTS } from '../server/guide/effects.js';

const TZ = 'America/Toronto';
let nextId = 1;
// Noon Toronto time on the given local day (17:00 UTC in winter).
const at = (day, hour = 12) => new Date(`${day}T${String(hour + 5).padStart(2, '0')}:00:00Z`);
const ev = (kind, day, details = {}, extra = {}) => ({
  id: nextId++, ts: at(day, extra.hour ?? 12), kind, actor_type: extra.actor_type || 'system',
  actor_id: null, subject_type: extra.subject_type || null, subject_id: extra.subject_id || null, details,
});

test('event + count: holds at the count, not before', () => {
  const when = { event: 'task.blocked_on_access', count: 2 };
  const one = [ev('task.blocked_on_access', '2026-12-01')];
  assert.equal(matchTrigger(when, one, { today: '2026-12-01', timeZone: TZ }).length, 0);
  const two = [...one, ev('brief.completed', '2026-12-01'), ev('task.blocked_on_access', '2026-12-01')];
  const m = matchTrigger(when, two, { today: '2026-12-01', timeZone: TZ });
  assert.equal(m.length, 1);
  assert.equal(m[0].count, 2);
  assert.equal(m[0].threshold.id, two[2].id);
});

test('same: type gives one subject per task type', () => {
  const when = { event: 'task.handed_off', same: 'type', count: 5 };
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push(ev('task.handed_off', '2026-12-01', { type: 'applicant_review', agent_id: 'a1' }));
  for (let i = 0; i < 4; i++) rows.push(ev('task.handed_off', '2026-12-01', { type: 'follow_up', agent_id: 'a2' }));
  rows.push(ev('task.handed_off', '2026-12-01', {})); // no type: ignored
  let m = matchTrigger(when, rows, { today: '2026-12-01', timeZone: TZ });
  assert.equal(m.length, 1);
  assert.deepEqual(m[0].parts, { type: 'applicant_review' });
  assert.equal(m[0].count, 6);
  rows.push(ev('task.handed_off', '2026-12-02', { type: 'follow_up', agent_id: 'a2' }));
  m = matchTrigger(when, rows, { today: '2026-12-02', timeZone: TZ });
  assert.deepEqual(m.map((x) => x.parts.type), ['applicant_review', 'follow_up'], 'earliest earned first');
  assert.equal(m[1].latest.details.agent_id, 'a2');
});

test('streak: consecutive untouched approvals per agent and type; every breaker resets it', () => {
  const when = { event: 'result.approved_untouched', same: 'agent+type', streak: 5 };
  const ok = (agent = 'a1', type = 'applicant_review') => ev('result.approved_untouched', '2026-12-01', { agent_id: agent, type });
  const opts = { today: '2026-12-01', timeZone: TZ };

  const rows = [ok(), ok(), ok(), ok()];
  assert.equal(matchTrigger(when, rows, opts).length, 0, 'four is not five');
  rows.push(ok());
  let m = matchTrigger(when, rows, opts);
  assert.equal(m.length, 1);
  assert.equal(m[0].streak, 5);
  assert.deepEqual(m[0].parts, { agent_id: 'a1', type: 'applicant_review' });

  for (const breaker of ['result.sent_back', 'result.approved_edited']) {
    const r = [ok(), ok(), ok(), ev(breaker, '2026-12-01', { agent_id: 'a1', type: 'applicant_review' }), ok(), ok(), ok(), ok()];
    assert.equal(matchTrigger(when, r, opts).length, 0, `${breaker} breaks the streak`);
    r.push(ok());
    assert.equal(matchTrigger(when, r, opts)[0].streak, 5);
  }
  // Trust events name the agent as the subject, not in details.
  for (const breaker of ['trust.promoted', 'trust.demoted']) {
    const r = [ok(), ok(), ok(), ok(), ok(),
      ev(breaker, '2026-12-01', { type: 'applicant_review', from: 'shadow', to: 'copilot' }, { subject_type: 'agent', subject_id: 'a1' }),
      ok(), ok()];
    assert.equal(matchTrigger(when, r, opts).length, 0, `${breaker} starts the count again`);
  }
  // A breaker for another agent or another type does not touch this streak.
  const r = [ok(), ok(), ok(), ev('result.sent_back', '2026-12-01', { agent_id: 'a2', type: 'applicant_review' }),
    ev('result.sent_back', '2026-12-01', { agent_id: 'a1', type: 'general' }), ok(), ok()];
  m = matchTrigger(when, r, opts);
  assert.equal(m.length, 1);
  assert.equal(m[0].streak, 5);
  // Two agents, separate streaks.
  const two = [ok('a1'), ok('a2'), ok('a1'), ok('a2'), ok('a1'), ok('a2'), ok('a1'), ok('a2'), ok('a1')];
  m = matchTrigger(when, two, opts);
  assert.deepEqual(m.map((x) => x.parts.agent_id), ['a1']);
});

test('next_day: holds only on a later local day than the event', () => {
  const when = { event: 'brief.completed', count: 1, next_day: true };
  // 23:30 Toronto on Dec 1 is already Dec 2 in UTC: the local day is what counts.
  const late = { ...ev('brief.completed', '2026-12-01'), ts: new Date('2026-12-02T04:30:00Z') };
  assert.equal(matchTrigger(when, [late], { today: '2026-12-01', timeZone: TZ }).length, 0, 'same day: wait');
  assert.equal(matchTrigger(when, [late], { today: '2026-12-02', timeZone: TZ }).length, 1, 'next day: offer');
  // In UTC the same instant is already Dec 2, so "today" Dec 2 is the same day there.
  assert.equal(matchTrigger(when, [late], { today: '2026-12-02', timeZone: 'UTC' }).length, 0);
});

test('distinct_days counts local days with member activity', () => {
  const when = { event: 'day.active', distinct_days: 3 };
  const m = (day, hour) => ev('session.login', day, {}, { actor_type: 'member', hour });
  const rows = [m('2026-12-01', 9), m('2026-12-01', 15), ev('day.started', '2026-12-02'), m('2026-12-03', 10)];
  const opts = { today: '2026-12-04', timeZone: TZ };
  assert.equal(matchTrigger(when, rows, opts).length, 0, 'two days, and system events do not count');
  rows.push(m('2026-12-04', 8));
  const out = matchTrigger(when, rows, opts);
  assert.equal(out.length, 1);
  assert.equal(out[0].days, 3);
});

test('keyring groups by agent and action', () => {
  const when = { event: 'task.blocked_on_access', count: 1 };
  const rows = [
    ev('task.blocked_on_access', '2026-12-01', { agent_id: 'a1', action: 'mark_reviewed', type: 'applicant_review' }),
    ev('task.blocked_on_access', '2026-12-01', { agent_id: 'a2', action: 'mark_reviewed', type: 'applicant_review' }),
  ];
  const m = matchTrigger(when, rows, { today: '2026-12-01', timeZone: TZ, group: 'agent+action' });
  assert.deepEqual(m.map((x) => x.key), ['a1:mark_reviewed', 'a2:mark_reviewed']);
  assert.equal(groupOf({ details: { agent_id: 'a1' } }, 'agent+action'), null);
  assert.deepEqual(kindsFor({ event: 'x', streak: 2 }).slice(0, 2), ['x', 'result.approved_edited']);
});

test('event as a list: either kind counts toward one total (the Drafts rule)', () => {
  const when = { event: ['result.approved_untouched', 'result.approved_edited'], count: 4 };
  assert.deepEqual(eventKinds(when), ['result.approved_untouched', 'result.approved_edited']);
  assert.deepEqual(kindsFor(when), ['result.approved_untouched', 'result.approved_edited']);
  assert.deepEqual(eventKinds({ event: 'x' }), ['x']);
  assert.deepEqual(eventKinds({ event: ['x', '', null, 3] }), ['x']);
  assert.deepEqual(eventKinds({}), []);
  assert.deepEqual(matchTrigger({ event: [], count: 1 }, [ev('x', '2026-12-01')], { today: '2026-12-01', timeZone: TZ }), []);

  const d = { agent_id: 'a1', type: 'general' };
  const rows = [
    ev('result.approved_untouched', '2026-12-01', d),
    ev('result.sent_back', '2026-12-01', d), // a send-back is not a finished draft
    ev('result.approved_edited', '2026-12-01', d),
    ev('result.approved_untouched', '2026-12-01', { agent_id: 'a2', type: 'applicant_review' }),
  ];
  assert.equal(matchTrigger(when, rows, { today: '2026-12-01', timeZone: TZ }).length, 0, 'three are not enough');
  rows.push(ev('result.approved_edited', '2026-12-02', d));
  rows.push(ev('result.approved_untouched', '2026-12-02', d));
  const m = matchTrigger(when, rows, { today: '2026-12-02', timeZone: TZ });
  assert.equal(m.length, 1, 'no `same`: every agent and type in one group');
  assert.equal(m[0].count, 5);
  assert.equal(m[0].threshold.id, rows[4].id, 'the fourth finished draft earned it');
  assert.equal(m[0].latest.id, rows[5].id);
  // A plain string still means exactly that one kind.
  assert.equal(matchTrigger({ event: 'result.approved_edited', count: 2 }, rows, { today: '2026-12-02', timeZone: TZ })[0].count, 2);
  // day.active inside a list still counts member activity.
  const active = matchTrigger({ event: ['day.active'], distinct_days: 2 },
    [ev('chief.named', '2026-12-01', {}, { actor_type: 'member' }), ev('x', '2026-12-02', {}, { actor_type: 'member' })],
    { today: '2026-12-02', timeZone: TZ });
  assert.equal(active[0].days, 2);
});

test('fillSay fills known placeholders and leaves unknown ones', () => {
  assert.equal(fillSay("That's {count} {type} tasks. Want a specialist?", { count: 6, type: 'applicant review' }),
    "That's 6 applicant review tasks. Want a specialist?");
  assert.equal(fillSay('{agent} is {streak} for {streak}. Promote to {next_rung}?', { agent: 'Rae', streak: 5, next_rung: rungName('copilot') }),
    'Rae is 5 for 5. Promote to Co-pilot?');
  assert.equal(fillSay('{nope} {count}', { count: 0 }), '{nope} 0');
});

test('score windows: this week, last week, by day, by agent, each task once', () => {
  const today = '2026-12-10';
  const row = (task, agent, day, hour = 12) => ({ subject_id: task, actor_id: agent, ts: at(day, hour) });
  const rows = [
    row('t1', 'a1', '2026-12-10'), row('t1', 'a1', '2026-12-10', 14), // same task twice: once
    row('t2', 'a2', '2026-12-04'), // first day of this week
    row('t3', 'a1', '2026-12-03'), // last day of last week
    row('t4', 'a1', '2026-11-27'), // first day of last week
    row('t5', 'a1', '2026-11-26'), // too old
  ];
  const s = scoreFromRows(rows, { today, timeZone: TZ, names: { a1: 'Rae', a2: 'Drafter' } });
  assert.equal(s.this_week, 2);
  assert.equal(s.last_week, 2);
  assert.equal(s.by_day.length, 7);
  assert.equal(s.by_day[0].day, '2026-12-04');
  assert.equal(s.by_day[6].day, today);
  assert.deepEqual(s.by_day.map((d) => d.n), [1, 0, 0, 0, 0, 0, 1]);
  assert.deepEqual(s.by_agent.map((a) => [a.name, a.n]).sort(), [['Drafter', 1], ['Rae', 1]]);
  assert.equal(shiftDay('2026-03-08', 1), '2026-03-09');
});

test('tweak validation follows tweak_fields', () => {
  const roster = EFFECTS.roster;
  assert.deepEqual(validateTweak(roster, { name: '  Rae  ' }), { name: 'Rae' });
  assert.throws(() => validateTweak(roster, { name: '' }), /required/);
  assert.throws(() => validateTweak(roster, { name: 'x'.repeat(25) }), /at most 24/);
  assert.throws(() => validateTweak(roster, { name: 'Rae', extra: 1 }), (e) => e.status === 400);
  assert.throws(() => validateTweak(roster, { name: 5 }), /text/);
  const keyring = EFFECTS.keyring;
  assert.deepEqual(validateTweak(keyring, { days: 14 }), { days: 14 });
  assert.deepEqual(validateTweak(keyring, { days: '3' }), { days: 3 });
  assert.throws(() => validateTweak(keyring, { days: 31 }), /1 to 30/);
  assert.throws(() => validateTweak(keyring, { days: 0 }), /1 to 30/);
  assert.throws(() => validateTweak(keyring, { days: 2.5 }), /whole number/);
  assert.throws(() => validateTweak(keyring, [1]), /object/);
  assert.equal(validateTweak(keyring, undefined), null);
});
