// The daily question. Once the first brief exists, Chief asks the Phase 0 question again on each
// new local day. While it is open, the owner's next message is the answer: it is logged, and when
// the Load Map is unlocked Chief turns it into Load Map items. Otherwise Chief keeps it for later
// (the Load Map backfills from every earlier answer when it unlocks).
import { query, tx } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { dayKey } from '../clock.js';
import { conflict } from '../routes/http.js';
import { getCompanyById, postMessage } from './company.js';
import { lockChief, ACTIVE_STATES } from './brief.js';
import { claimChief, releaseChief } from './chat.js';
import { draftLoadItems, loadMapStatus } from './loadmap.js';
import { track } from './background.js';

export const QUESTION = "What did you do yesterday that you shouldn't have?";

export const DAILY_LINES = {
  added: (n) => `Got it. ${n} new on your Load Map.`,
  none: 'Got it. Nothing new for your Load Map.',
  kept: "Noted. I'm keeping a list.",
  failed: "I couldn't add that to your Load Map just now. Your answer is saved.",
  capped: "Today's spend cap is reached, so I couldn't map that yet. Your answer is saved.",
};

const runner = (client) => (client ? client.query.bind(client) : query);

/** Open = the latest daily chief.asked is newer than the latest owner.answered. */
export async function dailyQuestionOpen(companyId, client) {
  const { rows: [r] } = await runner(client)(
    `select (select max(id) from event where company_id = $1 and kind = 'chief.asked' and details->>'daily' = 'true') as asked,
            (select max(id) from event where company_id = $1 and kind = 'owner.answered') as answered`,
    [companyId]);
  if (r.asked === null) return false;
  return r.answered === null || BigInt(r.asked) > BigInt(r.answered);
}

/**
 * Asks the daily question at most once per local day, and only once a brief exists.
 * Any chief.asked today counts, so the day Chief asks its first question is not asked twice.
 * An unanswered daily question is not asked again: one open question, not a pile of them.
 * Returns true if it asked.
 */
export async function askDailyQuestion(company) {
  const companyId = company?.id;
  if (!companyId) return false;
  const tz = company.timezone || (await getCompanyById(companyId))?.timezone;
  return tx(async (client) => {
    const chief = await lockChief(client, companyId);
    if (!chief?.name) return false;
    const { rows: briefs } = await client.query(
      'select 1 from brief where company_id = $1 and state = any($2) limit 1', [companyId, ACTIVE_STATES]);
    if (!briefs.length) return false;
    const day = dayKey(tz);
    const { rows: [last] } = await client.query(
      `select ts from event where company_id = $1 and kind = 'chief.asked' order by id desc limit 1`, [companyId]);
    if (last && dayKey(tz, new Date(last.ts)) === day) return false;
    if (await dailyQuestionOpen(companyId, client)) return false;

    await postMessage(client, { companyId, authorType: 'agent', authorId: chief.id, body: QUESTION });
    await logEvent({
      company_id: companyId, actor_type: 'agent', actor_id: chief.id,
      kind: 'chief.asked', details: { question: QUESTION, daily: true, day },
    }, client);
    return true;
  });
}

/**
 * The owner's answer to the daily question. Locked Load Map: Chief notes it. Unlocked: Chief maps
 * it in the background and says how many items it added. Chief counts as busy until then.
 */
export async function answerDaily({ companyId, memberId, text }) {
  if (!claimChief(companyId)) throw conflict('busy', 'Chief is busy. Try again in a moment.');
  let started = false;
  try {
    const company = await getCompanyById(companyId);
    const out = await tx(async (client) => {
      const chief = await lockChief(client, companyId);
      if (!(await dailyQuestionOpen(companyId, client))) throw conflict('wrong_stage', 'There is no open question.');
      const day = dayKey(company.timezone);
      const msg = await postMessage(client, { companyId, authorType: 'member', authorId: memberId, body: text });
      const ev = await logEvent({
        company_id: companyId, actor_type: 'member', actor_id: memberId,
        kind: 'owner.answered', details: { text, daily: true, day },
      }, client);
      const unlocked = (await loadMapStatus(companyId, client)) === 'unlocked';
      return { unlocked, eventId: ev.id, messageId: msg.id, chiefId: chief.id };
    });
    if (!out.unlocked) {
      // Its own transaction: messages in one transaction share a created_at, and the thread
      // must show the answer before Chief's line.
      await tx((client) => postMessage(client, { companyId, authorType: 'agent', authorId: out.chiefId, body: DAILY_LINES.kept }));
    } else {
      started = true;
      track(mapAnswer({ company, text, ...out }), 'daily');
    }
  } finally {
    if (!started) releaseChief(companyId);
  }
}

async function mapAnswer({ company, text, eventId, messageId, chiefId }) {
  const say = (client, kind, body) => postMessage(client, { companyId: company.id, authorType: 'agent', authorId: chiefId, kind, body });
  let posted = false;
  let failure = DAILY_LINES.failed;
  try {
    const r = await draftLoadItems({
      company, text, sourceEventId: eventId, subject: { type: 'message', id: messageId },
      // Chief's count goes out with the items, so the page never shows one without the other.
      inTx: async (client, added) => {
        releaseChief(company.id);
        await say(client, 'text', added.length ? DAILY_LINES.added(added.length) : DAILY_LINES.none);
      },
    });
    posted = r.status === 'ok';
    if (r.status === 'blocked') failure = DAILY_LINES.capped;
  } catch (err) {
    console.error('[daily] mapping the answer failed:', err.message);
  } finally {
    releaseChief(company.id);
  }
  if (!posted) await tx((client) => say(client, 'notice', failure));
}
