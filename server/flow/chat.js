// Free chat with Chief once the brief exists. One reply at a time per company: a second message
// while Chief is still answering gets 409 busy rather than a queue of half-answered questions.
// Phase 1: Chief sees the day, the modules, any open offer and the Load Map counts, its reply is
// capped at a few sentences, and asking for a module plainly unlocks it (Principle 7).
import { query, tx } from '../db/pool.js';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { dayKey, daysBetween, now } from '../clock.js';
import { conflict } from '../routes/http.js';
import { getCompanyById, getAgents, getOwner, getThreadId, postMessage } from './company.js';
import { runAgent, AUTH_MESSAGE } from './runs.js';
import { validateChatReply } from './shapes.js';
import { track } from './background.js';
import { unlockOnRequest } from '../guide/engine.js';

const HISTORY = 20;
const pending = new Set();

/** Modules the owner can ask for by name in chat. Anything else in unlock_request is ignored. */
export const UNLOCKABLE = Object.freeze(['load_map', 'roster', 'trust_ladder', 'keyring', 'scoreboard']);

export const chatPending = (companyId) => pending.has(companyId);

/**
 * Chief is busy (a chat reply or a Load Map pass over a daily answer). Claim before the first
 * await so two requests cannot both get past the check. Returns false when already taken.
 */
export function claimChief(companyId) {
  if (pending.has(companyId)) return false;
  pending.add(companyId);
  return true;
}

export function releaseChief(companyId) {
  pending.delete(companyId);
}

// Tests swap the engine's unlockOnRequest for a spy. Production always calls the engine.
let unlockImpl = null;
export function setUnlockOnRequest(fn) {
  unlockImpl = fn;
}
const unlock = (client, args) => (unlockImpl || unlockOnRequest)(client, args);

async function history(companyId) {
  const { rows } = await query(
    `select author_type, body from message
      where company_id = $1 and kind in ('text', 'brief_card') and author_type in ('member', 'agent')
      order by created_at desc limit $2`, [companyId, HISTORY]);
  return rows.reverse().map((m) => ({ author: m.author_type === 'member' ? 'owner' : 'chief', body: m.body }));
}

/**
 * Cuts `text` after its `max`-th sentence. A sentence ends at . ! or ? (plus any closing quote
 * or bracket) followed by white space or the end. Text with no such ending is left whole.
 */
export function trimSentences(text, max = Number(config.chief?.chat_max_sentences) || 3) {
  const s = String(text ?? '').trim();
  if (!(max > 0)) return s;
  const re = /[.!?]+["'”’)\]]*(?=\s|$)/g;
  let count = 0;
  let m;
  while ((m = re.exec(s))) {
    count++;
    if (count === max) return s.slice(0, m.index + m[0].length).trim();
  }
  return s;
}

/** Load Map counts for the chat context and the State: open items by bucket, plus handed off. */
export async function loadMapCounts(companyId, client) {
  const run = client ? client.query.bind(client) : query;
  const { rows: [c] } = await run(
    `select count(*) filter (where state = 'open' and bucket = 'keep')::int as keep,
            count(*) filter (where state = 'open' and bucket = 'hand_off')::int as hand_off,
            count(*) filter (where state = 'open' and bucket = 'undecided')::int as undecided,
            count(*) filter (where state = 'handed_off')::int as handed_off
       from load_item where company_id = $1`, [companyId]);
  return c;
}

/** Day number: local days since the owner was created, plus 1 (same rule as State.day). */
export function dayNumber(company, owner) {
  if (!owner?.created_at) return 1;
  const tz = company.timezone;
  return daysBetween(dayKey(tz, new Date(owner.created_at)), dayKey(tz, now())) + 1;
}

/** The context Chief gets with every chat message (P1.3). */
export async function chatContext(company, owner, stage) {
  const cid = company.id;
  const { rows: [ctx] } = await query(
    `select (select count(*)::int from needs_you where company_id = $1 and state = 'open') as inbox_open,
            (select goal from brief where company_id = $1 and state <> 'discarded' order by created_at desc limit 1) as brief_goal,
            (select say from offer where company_id = $1 and status = 'open' order by created_at desc limit 1) as open_offer,
            exists (select 1 from brief where company_id = $1 and standing and state in ('confirmed', 'completed')) as standing`,
    [cid]);
  const { rows: mods } = await query('select module, status from module_state where company_id = $1', [cid]);
  const modules = Object.fromEntries(mods.map((m) => [m.module, m.status]));
  return {
    stage,
    inbox_open: ctx.inbox_open,
    brief_goal: ctx.brief_goal || '',
    day: dayNumber(company, owner),
    modules,
    open_offer: ctx.open_offer || null,
    standing: ctx.standing === true,
    load_map_counts: modules.load_map === 'unlocked' ? await loadMapCounts(cid) : null,
  };
}

/** Posts the owner's message and starts Chief's reply in the background. */
export async function startChat({ companyId, memberId, text, stage }) {
  if (!claimChief(companyId)) throw conflict('busy', 'Chief is still answering.');
  try {
    const past = await history(companyId);
    const threadId = await getThreadId(companyId);
    const messageId = await tx(async (client) => {
      const msg = await postMessage(client, { companyId, authorType: 'member', authorId: memberId, body: text });
      await logEvent({
        company_id: companyId, actor_type: 'member', actor_id: memberId,
        kind: 'message.posted', subject_type: 'message', subject_id: msg.id, details: { thread_id: threadId },
      }, client);
      return msg.id;
    });
    track(reply({ companyId, memberId, text, stage, past, threadId, messageId }), 'chat');
  } catch (err) {
    releaseChief(companyId);
    throw err;
  }
}

/** unlock_request from the run: the validated value when shapes.js passes it on, else the raw output. */
function unlockRequest(r) {
  const v = r.value?.unlock_request ?? r.result?.structured?.unlock_request ?? null;
  return UNLOCKABLE.includes(v) ? v : null;
}

async function reply({ companyId, memberId, text, stage, past, threadId, messageId }) {
  let body;
  let kind = 'text';
  let chief;
  let company;
  let requested = null;
  try {
    company = await getCompanyById(companyId);
    ({ chief } = await getAgents(companyId));
    const owner = await getOwner(companyId);
    const context = await chatContext(company, owner, stage);
    const r = await runAgent({
      company, agent: chief,
      purpose: 'chief_chat',
      rung: 'none',
      input: {
        owner_name: owner?.name || '', chief_name: chief.name, company_name: company.name,
        history: past, text, context,
      },
      // A chat run belongs to no task or brief; it answers the owner's message.
      subject: { type: 'message', id: messageId },
      maxTurns: 2,
      validate: validateChatReply,
    });
    if (r.status === 'ok') {
      // The prompt asks for the cap; the server enforces it, so a long answer never reaches the thread.
      body = trimSentences(r.value.reply);
      requested = unlockRequest(r);
    } else {
      kind = 'notice';
      if (r.status === 'blocked') body = "Today's spend cap is reached. Raise it in Needs You and I can keep going.";
      else if (r.error.code === 'auth') body = AUTH_MESSAGE;
      else body = "I couldn't reply just now. Try again in a moment.";
    }
  } catch (err) {
    console.error('[chat] reply failed:', err.message);
    kind = 'notice';
    body = "I couldn't reply just now. Try again in a moment.";
  }
  if (!chief) {
    releaseChief(companyId);
    return;
  }
  try {
    await tx(async (client) => {
      // Unlock first, in the same transaction as the reply, so the panel and the words arrive together.
      // A savepoint keeps a failed unlock from taking Chief's reply down with it.
      if (requested) {
        await client.query('savepoint unlock_request');
        try {
          await unlock(client, { company, module: requested, memberId });
          await client.query('release savepoint unlock_request');
        } catch (err) {
          console.error('[chat] unlock request failed:', err.message);
          await client.query('rollback to savepoint unlock_request');
        }
      }
      const msg = await postMessage(client, { companyId, authorType: 'agent', authorId: chief.id, kind, body });
      // Clear the flag before logging, so the refetch triggered by the event sees chat_pending false.
      releaseChief(companyId);
      await logEvent({
        company_id: companyId, actor_type: 'agent', actor_id: chief.id,
        kind: 'message.posted', subject_type: 'message', subject_id: msg.id, details: { thread_id: threadId },
      }, client);
    });
  } finally {
    releaseChief(companyId);
  }
}
