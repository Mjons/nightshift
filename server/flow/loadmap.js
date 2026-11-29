// The Load Map: everything still on the owner, sorted into keep or hand off. Chief fills it from
// the owner's answers (chief_loadmap), the owner adds, moves and drops items, and handing an item
// off turns it into a brief that the item's worker runs.
import { query, tx } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { now } from '../clock.js';
import { conflict, notFound } from '../routes/http.js';
import { getAgents, getOwner, getCompanyById, postMessage, isHighSignal, usesSampleData } from './company.js';
import { runAgent } from './runs.js';
import { track } from './background.js';
import {
  lockChief, draftBrief, startItemBrief, ACTIVE_STATES, IN_PROGRESS_STATES, APPLICANT_TYPE, GENERAL_TYPE,
} from './brief.js';
import { starterKinds, starterFor } from '../starters.js';

export const BUCKETS = Object.freeze(['keep', 'hand_off', 'undecided']);
export const MAX_ITEMS = 8;
export const TITLE_MAX = 80;
export const DETAIL_MAX = 2000;
const CHIEF_MAX_TURNS = 4;

const ITEM_COLUMNS = 'id, title, detail, bucket, reason, type_key, type_label, source, state, brief_id, created_at, updated_at';

// ---- LoadMapDraft --------------------------------------------------------------------------

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const clipText = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max).trim() : '');

/** lower_snake, at most 40 characters, or null when nothing usable is left. */
export function normalizeTypeKey(v) {
  if (typeof v !== 'string') return null;
  const k = v.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40).replace(/_+$/, '');
  return k || null;
}

/**
 * LoadMapDraft (P1.3). Local stand-in until shapes.js has validateLoadMapDraft (Worker 2b); swap
 * the call in draftLoadItems when it lands. Lenient where a fix is obvious (a long title is cut,
 * a ninth item is dropped, an unknown bucket is left undecided), strict where nothing can be kept.
 */
export function validateLoadMap(raw) {
  if (!isObj(raw)) return { ok: false, message: 'Load Map draft is not an object.' };
  if (!Array.isArray(raw.items)) return { ok: false, message: 'Load Map draft has no items list.' };
  const items = [];
  for (const it of raw.items) {
    if (items.length >= MAX_ITEMS) break;
    if (!isObj(it)) continue;
    const title = clipText(it.title, TITLE_MAX);
    if (!title) continue;
    const type_key = normalizeTypeKey(it.type_key);
    items.push({
      title,
      detail: clipText(it.detail, DETAIL_MAX),
      bucket: BUCKETS.includes(it.bucket) ? it.bucket : 'undecided',
      reason: clipText(it.reason, 500),
      type_key,
      type_label: type_key ? (clipText(it.type_label, 60) || null) : null,
    });
  }
  return { ok: true, value: { say: clipText(raw.say, 500), items } };
}

// ---- reads ---------------------------------------------------------------------------------

export function itemShape(r) {
  if (!r) return null;
  const { id, title, detail, bucket, reason, type_key, type_label, source, state, brief_id, created_at, updated_at } = r;
  return { id, title, detail, bucket, reason, type_key, type_label, source, state, brief_id, created_at, updated_at };
}

export async function loadMapStatus(companyId, client) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `select status from module_state where company_id = $1 and module = 'load_map'`, [companyId]);
  return rows[0]?.status || 'locked';
}

/** Every item still in view (dropped ones leave the map), oldest first. */
export async function listItems(companyId, client) {
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `select ${ITEM_COLUMNS} from load_item where company_id = $1 and state <> 'dropped'
      order by created_at, title`, [companyId]);
  return rows.map(itemShape);
}

// ---- Chief turns an answer into items ------------------------------------------------------

/**
 * The brief already covering a type, if any: an answer brief (not a one-item Load Map brief)
 * that is drafting, drafted, confirmed or done. Items of that type arrive already handed off.
 */
async function coveringBrief(client, companyId, typeKey) {
  if (!typeKey) return null;
  const { rows } = await client.query(
    `select b.id from brief b join task_type t on t.id = b.task_type_id
      where b.company_id = $1 and t.key = $2 and b.load_item_id is null and b.state = any($3)
      order by b.standing desc, b.created_at desc limit 1`, [companyId, typeKey, ACTIVE_STATES]);
  return rows[0]?.id || null;
}

async function loadMapInput(company, text) {
  const [{ chief }, owner, { rows: existing }, { rows: types }] = await Promise.all([
    getAgents(company.id),
    getOwner(company.id),
    query(`select title, bucket, state from load_item where company_id = $1 order by created_at`, [company.id]),
    // Applicant review is offered to Chief as a type only in the High Signal sample.
    query(`select key, label from task_type where company_id = $1 and ($2 or key <> $3) order by created_at, key`,
      [company.id, isHighSignal(company), APPLICANT_TYPE]),
  ]);
  // The common kinds of work from the catalog, minus the ones this company already has (those
  // are in task_types, and the company's own kinds come first). Chief labels with these keys
  // when the work fits, so the same work is counted under one key instead of several.
  const have = new Set(types.map((t) => t.key));
  return {
    chief,
    input: {
      owner_name: owner?.name || '',
      chief_name: chief?.name || '',
      company_name: company.name,
      text,
      existing,
      task_types: types,
      starters: starterKinds().filter((s) => !have.has(s.key)),
    },
  };
}

/** Inserts the drafted items Chief found (minus repeats). Returns the rows added. */
async function insertItems(client, { company, chief, items, sourceEventId }) {
  const { rows: have } = await client.query(
    'select lower(title) as t from load_item where company_id = $1', [company.id]);
  const seen = new Set(have.map((r) => r.t));
  // The company's own label for a kind of work wins, so a Load Map item and its kind of work never
  // disagree (ensureTaskType keeps an existing label too).
  const { rows: kinds } = await client.query('select key, label from task_type where company_id = $1', [company.id]);
  const ownLabel = new Map(kinds.map((k) => [k.key, k.label]));
  const base = now().getTime();
  const added = [];
  for (const raw of items) {
    // Outside the High Signal sample there is no applicant review to hand work to.
    let it = raw.type_key === APPLICANT_TYPE && !isHighSignal(company) ? { ...raw, type_key: null, type_label: null } : raw;
    // A catalog key carries a fixed label, whatever wording came back: the company's own label for
    // that kind when it has one, else the catalog's.
    const starter = starterFor(it.type_key);
    if (starter) it = { ...it, type_label: ownLabel.get(it.type_key) || starter.label };
    const key = it.title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const briefId = await coveringBrief(client, company.id, it.type_key);
    // A millisecond apart, so the map keeps Chief's order.
    const at = new Date(base + added.length);
    const { rows: [row] } = await client.query(
      `insert into load_item (company_id, title, detail, bucket, reason, type_key, type_label, source,
                              source_event_id, state, brief_id, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, 'answer', $8, $9, $10, $11, $11)
       returning ${ITEM_COLUMNS}`,
      [company.id, it.title, it.detail, briefId ? 'hand_off' : it.bucket, it.reason, it.type_key, it.type_label,
        sourceEventId ?? null, briefId ? 'handed_off' : 'open', briefId, at]);
    await logEvent({
      company_id: company.id, actor_type: 'agent', actor_id: chief.id,
      kind: 'loadmap.item_added', subject_type: 'load_item', subject_id: row.id,
      details: {
        title: row.title, bucket: row.bucket, source: 'answer',
        ...(briefId ? { brief_id: briefId } : {}),
        // Which starter the work matched, so the log can show how often the catalog fits.
        ...(starter ? { starter: starter.key } : {}),
      },
    }, client);
    added.push(row);
  }
  return added;
}

/**
 * Runs chief_loadmap over one answer and stores the items. `inTx(client, added)` runs inside the
 * transaction that stores them.
 * -> { status: 'ok', added: [items] } | { status: 'blocked' } | { status: 'failed', error }
 */
export async function draftLoadItems({ company, text, sourceEventId = null, subject, inTx = null }) {
  const { chief, input } = await loadMapInput(company, text);
  if (!chief) return { status: 'failed', error: { code: 'crashed', message: 'No Chief.' } };
  const r = await runAgent({
    company, agent: chief,
    purpose: 'chief_loadmap',
    rung: 'none',
    input,
    subject: subject || { type: 'company', id: company.id },
    maxTurns: CHIEF_MAX_TURNS,
    validate: validateLoadMap,
  });
  if (r.status !== 'ok') return r;
  // inTx lets the caller post Chief's line in the same transaction as the items it counts.
  const added = await tx(async (client) => {
    const rows = await insertItems(client, { company, chief, items: r.value.items, sourceEventId });
    if (inTx) await inTx(client, rows);
    return rows;
  });
  return { status: 'ok', added: added.map(itemShape), say: r.value.say };
}

// ---- unlock: backfill from earlier answers ---------------------------------------------------

/**
 * The first answer's event id when it already became a Load Map item (a company that is not the
 * High Signal sample hands its first answer off on day one), else null. That one item does not
 * count as "the map has items", so the unlock still maps every later answer.
 */
async function dayOneAnswerId(company, client) {
  // The High Signal sample keeps the Phase 1 rule exactly: its first answer is mapped at unlock.
  if (await usesSampleData(company, client)) return null;
  const companyId = company.id;
  const run = client ? client.query.bind(client) : query;
  const { rows: [r] } = await run(
    `select li.source_event_id as id from load_item li
      where li.company_id = $1 and li.source = 'answer'
        and li.source_event_id = (select min(id) from event where company_id = $1 and kind = 'owner.answered')
      limit 1`, [companyId]);
  return r?.id ?? null;
}

const backfilling = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits until the transaction `xid` has finished. -> 'committed' | 'aborted' | 'unknown'. */
async function waitForTx(xid, timeoutMs = 120_000) {
  if (!xid) return 'committed';
  const start = Date.now();
  for (let wait = 10; Date.now() - start < timeoutMs; wait = Math.min(wait * 2, 250)) {
    const { rows: [r] } = await query('select pg_xact_status($1::xid8) as s', [xid]);
    if (r.s === 'committed' || r.s === 'aborted') return r.s;
    await sleep(wait);
  }
  return 'unknown';
}

/** Runs chief_loadmap over every earlier answer, in order, once the unlock has committed. */
export async function backfill(companyId, xid = null) {
  if (backfilling.has(companyId)) return 0;
  backfilling.add(companyId);
  try {
    if ((await waitForTx(xid)) !== 'committed') return 0;
    const company = await getCompanyById(companyId);
    const { rows: [{ n }] } = await query(
      `select count(*)::int as n from load_item where company_id = $1 and ($2::bigint is null or source_event_id is distinct from $2)`,
      [companyId, await dayOneAnswerId(company)]);
    if (n > 0) return 0;
    // An answer that already became an item (a blank company's day one) is not mapped twice.
    const { rows: answers } = await query(
      `select e.id, e.details->>'text' as text from event e
        where e.company_id = $1 and e.kind = 'owner.answered' and coalesce(e.details->>'text', '') <> ''
          and not exists (select 1 from load_item li where li.company_id = e.company_id and li.source_event_id = e.id)
        order by e.id`, [companyId]);
    let total = 0;
    let failed = 0;
    for (const a of answers) {
      const r = await draftLoadItems({ company, text: a.text, sourceEventId: a.id });
      // A spend cap stops every later run the same way; the cap item in Needs You says so.
      if (r.status === 'blocked') break;
      if (r.status === 'failed') failed++;
      else total += r.added.length;
    }
    if (failed && !total) {
      const { chief } = await getAgents(companyId);
      await tx((client) => postMessage(client, {
        companyId, authorType: 'agent', authorId: chief.id, kind: 'notice',
        body: "I couldn't fill your Load Map just now. Add items yourself, or tell me what's on your plate.",
      }));
    }
    return total;
  } finally {
    backfilling.delete(companyId);
  }
}

/**
 * Accept effect for the load_map offer (and an early unlock by asking). Runs inside the guide
 * engine's transaction. Chief's runs take seconds, so they go to the background and start only
 * after that transaction has committed: an unlock that rolls back fills nothing.
 */
export async function onLoadMapUnlocked(client, { company } = {}) {
  if (!company?.id) return;
  const { rows: [{ n }] } = await client.query(
    `select count(*)::int as n from load_item where company_id = $1 and ($2::bigint is null or source_event_id is distinct from $2)`,
    [company.id, await dayOneAnswerId(company, client)]);
  if (n > 0) return;
  const { rows: [{ xid }] } = await client.query('select pg_current_xact_id()::text as xid');
  track(backfill(company.id, xid), 'loadmap');
}

// ---- owner actions -------------------------------------------------------------------------

async function lockItem(client, companyId, itemId) {
  const { rows: [item] } = await client.query(
    `select * from load_item where id = $1 and company_id = $2 for update`, [itemId, companyId]);
  if (!item) throw notFound('No such item.');
  return item;
}

export async function addItem({ companyId, memberId, title, detail = '' }) {
  return tx(async (client) => {
    const at = now();
    const { rows: [row] } = await client.query(
      `insert into load_item (company_id, title, detail, bucket, source, created_at, updated_at)
       values ($1, $2, $3, 'undecided', 'owner', $4, $4) returning ${ITEM_COLUMNS}`,
      [companyId, title, detail, at]);
    await logEvent({
      company_id: companyId, actor_type: 'member', actor_id: memberId,
      kind: 'loadmap.item_added', subject_type: 'load_item', subject_id: row.id,
      details: { title, bucket: 'undecided', source: 'owner' },
    }, client);
    return itemShape(row);
  });
}

/** patch: any of { bucket, title, detail, state: 'dropped' }, already checked by the route. */
export async function updateItem({ companyId, memberId, itemId, patch }) {
  return tx(async (client) => {
    const item = await lockItem(client, companyId, itemId);
    if (item.state !== 'open') throw conflict('wrong_state', 'Only an open item can be changed.');
    const base = { company_id: companyId, actor_type: 'member', actor_id: memberId, subject_type: 'load_item', subject_id: itemId };
    const at = now();

    const edited = ['title', 'detail'].filter((f) => f in patch && patch[f] !== item[f]);
    if (edited.length) {
      await client.query(
        `update load_item set title = $2, detail = $3, updated_at = $4 where id = $1`,
        [itemId, patch.title ?? item.title, patch.detail ?? item.detail, at]);
      await logEvent({ ...base, kind: 'loadmap.item_edited', details: { fields: edited } }, client);
    }
    if (patch.bucket && patch.bucket !== item.bucket) {
      await client.query(`update load_item set bucket = $2, updated_at = $3 where id = $1`, [itemId, patch.bucket, at]);
      await logEvent({ ...base, kind: 'loadmap.item_moved', details: { from: item.bucket, to: patch.bucket } }, client);
    }
    if (patch.state === 'dropped') {
      await client.query(`update load_item set state = 'dropped', updated_at = $2 where id = $1`, [itemId, at]);
      await logEvent({ ...base, kind: 'loadmap.item_dropped', details: {} }, client);
    }
    const { rows: [row] } = await client.query(`select ${ITEM_COLUMNS} from load_item where id = $1`, [itemId]);
    return itemShape(row);
  });
}

/** Hand off: a brief in drafting for this item, then Chief drafts it in the background. */
export async function handOffItem({ companyId, memberId, itemId }) {
  const briefId = await tx(async (client) => {
    const chief = await lockChief(client, companyId);
    const item = await lockItem(client, companyId, itemId);
    if (item.bucket !== 'hand_off' || item.state !== 'open') {
      throw conflict('wrong_state', 'Only an open item in Hand off can be handed off.');
    }
    // One brief in progress at a time: the brief card shows the newest, so a second would hide the first.
    const { rows: busy } = await client.query(
      `select 1 from brief where company_id = $1 and state = any($2) limit 1`, [companyId, IN_PROGRESS_STATES]);
    if (busy.length) throw conflict('busy', 'Finish the brief in progress first.');

    // Applicant work goes to the applicant reviewer only in the High Signal sample.
    const company = await getCompanyById(companyId, client);
    const handed = item.type_key === APPLICANT_TYPE && !isHighSignal(company)
      ? { ...item, type_key: GENERAL_TYPE, type_label: null }
      : item;
    return startItemBrief(client, { companyId, memberId, chiefId: chief.id, item: handed });
  });
  track(draftBrief(companyId, briefId), 'brief');
  return briefId;
}
