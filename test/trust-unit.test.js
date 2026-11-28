// Pure parts of the trust work: Keyring encryption and the Phase 1 shapes. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const { encryptSecret, decryptSecret, keyringKey, KeyringError } = await import('../server/flow/crypto.js');
const shapes = await import('../server/flow/shapes.js');

const KEY = crypto.randomBytes(32).toString('hex');
const SECRET = 'postgres://writer:s3cret-pass@127.0.0.1:5433/highsignal_sample';

test('crypto: round trip, fresh IV each time, v1 format', () => {
  const a = encryptSecret(SECRET, KEY);
  const b = encryptSecret(SECRET, KEY);
  assert.notEqual(a, b, 'a fresh IV makes every ciphertext different');
  for (const blob of [a, b]) {
    const parts = blob.split(':');
    assert.equal(parts.length, 4);
    assert.equal(parts[0], 'v1');
    assert.equal(parts[1].length, 24, '12-byte IV');
    assert.equal(parts[2].length, 32, '16-byte tag');
    assert.ok(!blob.includes('s3cret'), 'no plaintext in the stored form');
    assert.equal(decryptSecret(blob, KEY), SECRET);
  }
});

test('crypto: any tamper, wrong key or bad format fails closed with a plain error', () => {
  const blob = encryptSecret(SECRET, KEY);
  const [v, iv, tag, data] = blob.split(':');
  const flip = (hex, i = 0) => hex.slice(0, i) + (hex[i] === '0' ? '1' : '0') + hex.slice(i + 1);
  const bad = [
    [v, iv, tag, flip(data, 5)].join(':'),
    [v, iv, flip(tag), data].join(':'),
    [v, flip(iv, 3), tag, data].join(':'),
    [v, iv, tag, data.slice(0, -2)].join(':'),
    ['v2', iv, tag, data].join(':'),
    [v, iv, tag].join(':'),
    [v, iv.slice(2), tag, data].join(':'),
    [v, iv, tag, 'zz'].join(':'),
    '', 'v1:::', null, 42,
  ];
  for (const b of bad) {
    assert.throws(() => decryptSecret(b, KEY), (err) => {
      assert.ok(err instanceof KeyringError);
      assert.ok(!err.message.includes('s3cret') && !err.message.includes(data), 'error carries no secret');
      return true;
    });
  }
  const otherKey = crypto.randomBytes(32).toString('hex');
  assert.throws(() => decryptSecret(blob, otherKey), KeyringError);
});

test('crypto: KEYRING_KEY must be exactly 64 hex characters', () => {
  for (const k of [undefined, '', 'abc', 'g'.repeat(64), '0'.repeat(63), '0'.repeat(65), crypto.randomBytes(16).toString('hex')]) {
    assert.throws(() => keyringKey(k), (err) => err instanceof KeyringError && /64 hex characters/.test(err.message));
    assert.throws(() => encryptSecret(SECRET, k ?? ''), KeyringError);
  }
  assert.equal(keyringKey(KEY.toUpperCase()).length, 32);
  assert.throws(() => encryptSecret('', KEY), KeyringError);
});

test('shapes: GeneralDraft', () => {
  const good = { title: 'Follow-up emails', summary: 'Three drafts.', draft: 'Hello,\nThanks.', assumptions: [], questions: ['Tone?'], sources: [] };
  const v = shapes.validateGeneralDraft({ ...good, extra: 1 });
  assert.equal(v.ok, true);
  assert.deepEqual(v.value, good);
  assert.deepEqual(v.stripped_fields, ['extra']);
  assert.equal(shapes.validateGeneralDraft({ ...good, draft: 'x'.repeat(6001) }).ok, false);
  assert.equal(shapes.validateGeneralDraft({ ...good, title: ' ' }).ok, false);
  assert.equal(shapes.validateGeneralDraft({ ...good, questions: 'one' }).ok, false);
  assert.equal(shapes.validateGeneralDraft(null).ok, false);
  assert.equal(shapes.validateGeneralDraft([]).ok, false);
});

test('shapes: LoadMapDraft', () => {
  const item = (title, extra = {}) => ({ title, detail: 'd', bucket: 'hand_off', reason: 'r', type_key: 'member_follow_ups', type_label: 'member follow-ups', ...extra });
  const v = shapes.validateLoadMapDraft({
    say: 'Here is your map.',
    items: [
      item('Follow up with new members'),
      item('Pricing changes', { bucket: 'keep', type_key: 'Pricing Calls!', type_label: '' }),
      item('follow up with new members'),
      item('x'.repeat(120)),
      ...Array.from({ length: 10 }, (_, i) => item(`Item ${i}`)),
    ],
  }, { existingTitles: ['Already there'] });
  assert.equal(v.ok, true);
  assert.equal(v.value.items.length, 8, 'at most 8 items');
  assert.equal(v.value.items[1].type_key, 'pricing_calls');
  assert.equal(v.value.items[1].type_label, 'pricing calls');
  assert.equal(v.value.items[2].title.length, 80, 'titles cut to 80');
  assert.ok(v.dropped >= 1);
  const dup = shapes.validateLoadMapDraft({ say: 's', items: [item('Already there')] }, { existingTitles: ['already there'] });
  assert.equal(dup.value.items.length, 0);
  assert.equal(shapes.validateLoadMapDraft({ say: 's', items: [item('a', { bucket: 'maybe' })] }).ok, false);
  assert.equal(shapes.validateLoadMapDraft({ say: '', items: [] }).ok, false);
  assert.equal(shapes.validateLoadMapDraft({ say: 's', items: 'x' }).ok, false);
});

test('shapes: ChatReply unlock_request is a known module or null', () => {
  assert.deepEqual(shapes.validateChatReply({ reply: ' Sure. ', unlock_request: 'keyring' }).value, { reply: 'Sure.', unlock_request: 'keyring' });
  assert.equal(shapes.validateChatReply({ reply: 'Hi' }).value.unlock_request, null);
  assert.equal(shapes.validateChatReply({ reply: 'Hi', unlock_request: 'admin' }).value.unlock_request, null);
  assert.equal(shapes.validateChatReply({ reply: '' }).ok, false);
});

test('actions: only known actions, for their own task type and subject, pass the request check', async () => {
  const { checkRequest, actionDef } = await import('../server/flow/actions.js');
  const ctx = { typeKey: 'applicant_review', subjectRef: 'app-1001' };
  assert.equal(checkRequest('mark_reviewed', { applicant_id: 'app-1001' }, ctx), null);
  assert.match(checkRequest('mark_reviewed', { applicant_id: 'app-1002' }, ctx), /different applicant/);
  assert.match(checkRequest('mark_reviewed', {}, ctx), /which applicant/);
  assert.match(checkRequest('mark_reviewed', { applicant_id: 'app-1001' }, { ...ctx, typeKey: 'general' }), /only allowed/);
  for (const a of ['constructor', '__proto__', 'toString', 'send_email', '', null]) {
    assert.equal(actionDef(a), null);
    assert.match(checkRequest(a, { applicant_id: 'app-1001' }, ctx), /does not know/);
  }
});
