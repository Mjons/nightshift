// Starters: the catalog in config/starters and its loader (server/starters.js). Pure: no
// database, no model. A bad starter file must stop the server at start, with a message that
// names the file and the field.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseStarter, loadStarters, starters, starterFor, starterKinds, starterForText,
  StarterError, SHAPES, COLUMN_KINDS, RESERVED_KEYS, MAX_STARTERS, MAX_COLUMNS,
} from '../server/starters.js';

const good = () => ({
  key: 'snack_rota',
  version: 1,
  label: 'snack rota',
  about: 'Who brings snacks to each game, and whether they confirmed.',
  words: ['snack', 'snacks'],
  brief: {
    goal: 'Draft the snack rota.',
    done_looks_like: 'A rota ready to share.',
    limits: 'Draft only. Nothing is sent.',
    check_in: 'When the draft is ready.',
    access_needed: 'None.',
  },
  list: {
    name: 'Snack rota',
    purpose: 'Who brings snacks and when',
    owner_only: false,
    say: "That's {count} snack rotas you've handed me. Want a list of who brings what?",
    columns: [
      { key: 'game', label: 'Game', kind: 'date' },
      { key: 'family', label: 'Family', kind: 'text' },
      { key: 'done', label: 'Done', kind: 'yes_no' },
    ],
  },
});

const refuses = (change, pattern) => {
  const s = good();
  change(s);
  assert.throws(() => parseStarter(s, { file: 'snack_rota.json' }), (err) => {
    assert.ok(err instanceof StarterError, `expected a StarterError, got ${err?.name}: ${err?.message}`);
    assert.match(err.message, /^Starter snack_rota\.json: /, 'the message names the file');
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

function tempCatalog(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-starters-'));
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
}

const named = (key, over = {}) => ({ ...good(), key, label: key.replace(/_/g, ' '), words: [key.replace(/_/g, ' ')], ...over });

// ---- the real catalog --------------------------------------------------------------------------

test('the catalog in config/starters loads, and every starter is whole', () => {
  const catalog = starters();
  assert.ok(catalog.list.length >= 12, 'the first set is there');
  assert.ok(catalog.list.length <= MAX_STARTERS);
  for (const s of catalog.list) {
    assert.equal(catalog.byKey.get(s.key), s);
    assert.ok(!RESERVED_KEYS.includes(s.key));
    assert.ok(SHAPES.some((shape) => s[shape]), `${s.key} has a shape`);
    assert.ok(Object.isFrozen(s) && Object.isFrozen(s.words) && Object.isFrozen(s.brief), `${s.key} is frozen`);
    if (s.list) {
      assert.ok(s.list.columns.length <= MAX_COLUMNS);
      for (const c of s.list.columns) assert.ok(COLUMN_KINDS.includes(c.kind));
    }
  }
  // The three built deep carry all three shapes.
  for (const key of ['money_owed', 'regular_update', 'lead_follow_up']) {
    const s = starterFor(key);
    assert.ok(s && s.list && s.routine && s.note, `${key} has a list, a routine and a note`);
  }
  assert.equal(starterFor('nope'), null);
  assert.equal(starterFor(null), null);
});

test('plain words in every starter: no em dashes, markup, links or exclamation marks', () => {
  const text = fs.readdirSync(path.join(import.meta.dirname, '..', 'config', 'starters'))
    .map((f) => fs.readFileSync(path.join(import.meta.dirname, '..', 'config', 'starters', f), 'utf8')).join('\n');
  assert.ok(!/[–—]/.test(text), 'no em or en dashes');
  assert.ok(!/[<>`]/.test(text), 'no markup');
  assert.ok(!/https?:|www\./i.test(text), 'no links');
  assert.ok(!/!/.test(text), 'no exclamation marks');
  // A starter never names a tool, an action or a switch.
  assert.ok(!/"(tools?|actions?|allowed_?tools|permission\w*|rung|grant|credential\w*|mcp\w*)"\s*:/i.test(text));
});

test('a list about people being judged is owner only', () => {
  const hiring = starterFor('hiring_prep');
  assert.equal(hiring.list.owner_only, true);
  assert.match(hiring.list.say, /Only you see it/);
  assert.match(hiring.brief.limits, /Never rate, rank, accept or reject a person/);
});

test('starterKinds: what Chief is told, in file order, and nothing else', () => {
  const kinds = starterKinds();
  assert.equal(kinds.length, starters().list.length);
  assert.deepEqual(Object.keys(kinds[0]), ['key', 'label', 'about', 'words']);
  assert.deepEqual(kinds.map((k) => k.key), [...kinds.map((k) => k.key)].sort());
  kinds[0].words.push('x'); // a copy: the catalog itself stays frozen
  assert.ok(!starters().list[0].words.includes('x'));
});

test('starterForText: the same kind of work lands on the same starter', () => {
  for (const t of ['chased parents for fees again', 'Fees for the spring camp', 'Remind the U12 parents who still owe', 'Collect money from the remaining kids']) {
    assert.equal(starterForText(t)?.key, 'money_owed', t);
  }
  assert.equal(starterForText('Wrote the weekly update on Sunday night')?.key, 'regular_update');
  assert.equal(starterForText('Followed up with two leads')?.key, 'lead_follow_up');
  assert.equal(starterForText('Fixed the gym door'), null);
  assert.equal(starterForText(''), null);
  assert.equal(starterForText(null), null);
  // Whole words only, and the longest match wins.
  assert.equal(starterForText('The coffee was freshly brewed'), null, '"fees" inside another word does not count');
  assert.equal(starterForText('pay suppliers on Friday')?.key, 'bills_to_pay', '"pay suppliers" beats "suppliers"');
  assert.equal(starterForText('called two suppliers')?.key, 'supplier_orders');
});

test('starterForText: ordinary work with a common word in it matches nothing', () => {
  // From the review: each of these used to land on a starter because of one broad word.
  for (const t of [
    'Paid the referee fees', 'Schedule a dentist appointment', 'Took stock of the equipment',
    'Lead the Saturday practice', 'Moved the meeting room chairs', 'Fixed the roof, bid goodbye to the old coach',
    'Estimate how many kids will come', 'Cleaned up after delivery of the new hoops', 'Rent a van for the trip',
    'Shift the boxes', 'First day of camp', 'Hiring a hall for the party',
  ]) {
    assert.equal(starterForText(t), null, t);
  }
});

// ---- one starter ---------------------------------------------------------------------------------

test('parseStarter accepts a good starter and freezes it', () => {
  const s = parseStarter(good(), { file: 'snack_rota.json' });
  assert.equal(s.key, 'snack_rota');
  assert.ok(Object.isFrozen(s.list.columns[0]));
  assert.throws(() => { s.label = 'x'; }, TypeError);
});

test('parseStarter refuses anything that is not plain data about a piece', () => {
  // Fields it does not know: a starter can never carry a tool, an action or a switch.
  refuses((s) => { s.tools = ['Bash']; }, /tools/);
  refuses((s) => { s.list.actions = ['send_email']; }, /actions/);
  refuses((s) => { s.list.columns[0].formula = '=A1'; }, /formula/);
  refuses((s) => { s.brief.model = 'x'; }, /model/);
  // Column kinds: only the five that hold plain values.
  refuses((s) => { s.list.columns[0].kind = 'link'; }, /columns\[0\]\.kind/);
  refuses((s) => { s.list.columns[0].kind = 'formula'; });
  // Text that could run, link or pass as markup.
  refuses((s) => { s.list.name = '=SUM(A1)'; }, /cannot start with/);
  refuses((s) => { s.about = 'See https://example.com for the rules of this.'; });
  // Every kind of link, not just http (from the review).
  for (const link of ['javascript:alert(1) in here', 'See example.com for more', 'ftp://x.y/z is the place',
    'A [click](//evil.org) link', 'Tom &amp; Jerry snacks here', 'mailto:me now please here']) {
    refuses((s) => { s.about = link; }, /not allowed/);
  }
  // Ordinary text still passes, including the [check] marker drafts use.
  for (const ok of ['Snacks, e.g. fruit, cost 3.5 each.', 'Note: snacks come first here.', 'Mark gaps with [check] please.']) {
    assert.equal(parseStarter({ ...good(), about: ok }, { file: 'snack_rota.json' }).about, ok);
  }
  refuses((s) => { s.list.purpose = 'Who <b>paid</b>'; });
  refuses((s) => { s.brief.goal = 'Draft it {now}.'; });
  refuses((s) => { s.list.say = 'Want a list for {agent}? I would use it.'; }, /only placeholder is \{count\}/);
  refuses((s) => { s.list.say = 'Want a list? It would be great!'; }, /exclamation/);
  refuses((s) => { s.about = 'Snacks — who brings them to each game.'; });
});

test('parseStarter checks keys, labels, words and shapes', () => {
  refuses((s) => { s.key = 'Snack Rota'; }, /key/);
  refuses((s) => { s.key = 'general'; }, /built-in kind of work/);
  refuses((s) => { s.key = 'applicant_review'; }, /built-in kind of work/);
  refuses((s) => { s.key = 'other_key'; }, /must match the file name/);
  refuses((s) => { s.version = 0; }, /version/);
  refuses((s) => { s.version = '1'; }, /version/);
  refuses((s) => { s.label = 'Snack rota'; }, /lower case/);
  refuses((s) => { s.words = []; }, /words/);
  refuses((s) => { s.words = ['Snacks']; }, /words\[0\]/);
  refuses((s) => { s.words = Array.from({ length: 13 }, (_, i) => `word${i}`); }, /words/);
  refuses((s) => { delete s.brief; }, /brief/);
  refuses((s) => { delete s.brief.limits; }, /brief\.limits/);
  refuses((s) => { delete s.list; }, /at least one of list, routine or note/);
  refuses((s) => { s.routine = { name: 'Rota', purpose: 'Draft the rota', every: 'hour', say: 'Want me to draft it every hour?' }; }, /routine\.every/);
  refuses((s) => { delete s.list.owner_only; }, /owner_only/);
});

test('parseStarter checks list columns', () => {
  refuses((s) => { s.list.columns = []; }, /columns/);
  refuses((s) => { s.list.columns = Array.from({ length: MAX_COLUMNS + 1 }, (_, i) => ({ key: `c${i}`, label: `C${i}`, kind: 'text' })); }, /columns/);
  refuses((s) => { s.list.columns[1].key = 'game'; }, /share a key/);
  refuses((s) => { s.list.columns[1].label = 'game'; }, /share a label/);
  refuses((s) => { s.list.columns[0] = { key: 'stage', label: 'Stage', kind: 'pick_one' }; }, /needs options/);
  refuses((s) => { s.list.columns[0] = { key: 'stage', label: 'Stage', kind: 'pick_one', options: ['One'] }; }, /options/);
  refuses((s) => { s.list.columns[0] = { key: 'stage', label: 'Stage', kind: 'pick_one', options: ['Yes', 'yes'] }; }, /options repeat/);
  refuses((s) => { s.list.columns[0].options = ['A', 'B']; }, /only a pick_one column has options/);
  const ok = good();
  ok.list.columns[0] = { key: 'stage', label: 'Stage', kind: 'pick_one', options: ['New', 'Done'] };
  assert.deepEqual(parseStarter(ok, { file: 'snack_rota.json' }).list.columns[0].options, ['New', 'Done']);
});

// ---- the folder ------------------------------------------------------------------------------------

test('loadStarters reads a folder in file name order and ignores other files', () => {
  const dir = tempCatalog({
    'b_two.json': named('b_two'),
    'a_one.json': named('a_one'),
    'README.md': 'not a starter',
  });
  const c = loadStarters(dir);
  assert.deepEqual(c.list.map((s) => s.key), ['a_one', 'b_two']);
  assert.equal(c.byKey.get('b_two').label, 'b two');
  assert.deepEqual(loadStarters(tempCatalog({})).list, [], 'an empty folder is an empty catalog');
});

test('loadStarters refuses a bad folder, naming the file', () => {
  const fails = (files, pattern) => assert.throws(() => loadStarters(tempCatalog(files)), (err) => {
    assert.ok(err instanceof StarterError, `${err?.name}: ${err?.message}`);
    assert.match(err.message, pattern);
    return true;
  });
  fails({ 'a_one.json': '{ not json' }, /^Starter a_one\.json: the file is not valid JSON\.$/);
  fails({ 'a_one.json': named('b_two') }, /a_one\.json: key "b_two" must match the file name/);
  fails({ 'a_one.json': named('a_one'), 'b_two.json': named('b_two', { label: 'a one' }) }, /b_two\.json: the label "a one" is already used by a_one\.json/);
  fails({ 'a_one.json': named('a_one', { words: ['shared word'] }), 'b_two.json': named('b_two', { words: ['shared-word'] }) },
    /b_two\.json: the word "shared-word" is already used by a_one\.json/);
  fails({ 'a_one.json': named('a_one', { words: ['follow up', 'follow-up'] }) }, /listed twice/);
  fails({ 'a_one.json': { ...named('a_one'), tools: ['Bash'] } }, /a_one\.json: .*tools/);
  const many = Object.fromEntries(Array.from({ length: MAX_STARTERS + 1 }, (_, i) => [`s${String(i).padStart(2, '0')}.json`, named(`s${String(i).padStart(2, '0')}`)]));
  fails(many, new RegExp(`The most allowed is ${MAX_STARTERS}`));
  assert.throws(() => loadStarters(path.join(os.tmpdir(), 'ns-starters-not-there')), /starters folder .* is missing/);
});
