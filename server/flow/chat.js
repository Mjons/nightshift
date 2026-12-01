// Free chat with Chief once the brief exists. One reply at a time per company: a second message
// while Chief is still answering gets 409 busy rather than a queue of half-answered questions.
// Phase 1: Chief sees the day, the modules, any open offer and the Load Map counts, its reply is
// capped at a few sentences, and asking for a module plainly unlocks it (Principle 7).
// Chief also gets a plain guide to the app and a read-only picture of the owner's situation, so
// the owner can ask it how things work or what to do next. Questions get a longer cap.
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
import { companySpend } from './spend.js';
import { frameworkFor, moduleAvailable } from '../guide/offers.js';
import { chiefRules } from './rules.js';
import { googleAvailable, googleConfigured, googleState, NOT_CONFIGURED_MESSAGE, HIGHSIGNAL_MESSAGE, SETUP_DOC } from './google.js';
import { isHighSignal } from './company.js';

const HISTORY = 20;
const NEEDS_YOU_SHOWN = 8;
const EVENTS_SHOWN = 10;
const BRIEFS_SHOWN = 5;

// Plain labels for the recent-events line Chief sees (same words as the Activity drawer).
// Run, tool and message events are left out: they are noise for "what happened lately".
const EVENT_LABEL = Object.freeze({
  'brief.drafted': 'Brief drafted', 'brief.edited': 'Brief edited', 'brief.confirmed': 'Brief confirmed',
  'brief.completed': 'Brief done', 'task.handed_off': 'Task handed off', 'task.failed': 'Task failed',
  'task.blocked_on_access': 'Task blocked on access', 'draft.delivered': 'Draft delivered',
  'draft.exported': 'Draft saved to folder', 'draft.copied': 'Draft copied',
  'draft.gmail_drafted': 'Draft put in Gmail drafts', 'draft.drive_saved': 'Draft saved to Drive',
  'connection.connected': 'Google connected', 'connection.disconnected': 'Google disconnected',
  'connection.needs_reconnect': 'Google needs a reconnect', 'connection.failed': 'Google sign-in did not finish',
  'result.approved_untouched': 'Draft approved as is', 'result.approved_edited': 'Draft approved with edits',
  'result.sent_back': 'Draft sent back', 'result.shipped': 'Shipped without review',
  'needs_you.resolved': 'Needs You item resolved', 'spend.cap_hit': 'Spend cap reached',
  'spend.cap_raised': 'Spend cap raised', 'offer.made': 'Chief made an offer', 'offer.answered': 'Offer answered',
  'module.state_changed': 'Module changed', 'module.requested': 'Asked for a module',
  'loadmap.item_added': 'Load Map item added', 'loadmap.item_handed_off': 'Load Map item handed off',
  'trust.promoted': 'Agent promoted', 'trust.demoted': 'Agent moved down a rung',
  'action.requested': 'Action requested', 'action.approved': 'Action approved', 'action.declined': 'Action declined',
  'action.executed': 'Action done', 'action.failed': 'Action failed',
  'grant.created': 'Access granted', 'grant.expired': 'Access expired', 'grant.revoked': 'Access revoked',
  'agent.created': 'Specialist created', 'agent.renamed': 'Agent renamed', 'agent.updated': 'Agent model changed',
  'agent.rule_added': 'Standing rule added', 'agent.rule_removed': 'Standing rule removed', 'agent.lesson_removed': 'Lesson removed',
  'agent.instructions_changed': 'Agent instructions changed',
  'sample.fed': 'New applicants arrived', 'owner.answered': 'Owner answered Chief',
  'boss.started': 'Offline afternoon started', 'boss.ended': 'Offline afternoon ended',
});

const QUESTION_START = /^(how|what|why|where|when|which|who|can|could|should|would|will|is|are|do|does|did|help|explain|tell me)\b/i;

/** True when the message ends with a question mark. The rule for answering instead of filing a daily answer. */
export const endsWithQuestion = (text) => /\?["'”’)\]]*\s*$/.test(String(text ?? ''));

/** True when the message reads as a question: gets the longer answer cap. */
export const isQuestion = (text) => endsWithQuestion(text) || QUESTION_START.test(String(text ?? '').trim());

/** The sentence cap for a reply: longer for questions (P-chat), short for everything else. */
export function replyCap(text) {
  const n = Number(isQuestion(text) ? config.chief?.answer_max_sentences : config.chief?.chat_max_sentences);
  if (Number.isInteger(n) && n > 0 && n <= 20) return n;
  return isQuestion(text) ? 8 : 3;
}
const pending = new Set();

/** Modules the owner can ask for by name in chat. Anything else in unlock_request is ignored. */
export const UNLOCKABLE = Object.freeze(['load_map', 'drafts', 'roster', 'trust_ladder', 'keyring', 'scoreboard', 'google']);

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

const ago = (ts) => {
  const mins = Math.max(0, Math.round((now().getTime() - new Date(ts).getTime()) / 60000));
  if (mins < 60) return `${mins} min ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)} h ago`;
  return `${Math.round(mins / 1440)} days ago`;
};

/**
 * What Chief needs to answer "what should I do" and "why can't I" questions: the open Needs You
 * items, the agents and their rungs, progress toward locked modules, today's spend and recent
 * events. Read only. Titles can hold applicant names; the prompt passes them as data.
 */
export async function situation(company) {
  const cid = company.id;
  const [items, agents, progress, recent, spend] = await Promise.all([
    query(`select kind, title from needs_you where company_id = $1 and state = 'open'
            order by created_at limit $2`, [cid, NEEDS_YOU_SHOWN]),
    query(`select a.name, a.kind, a.specialist, tt.label as task_label, t.rung, t.streak
             from agent a
             left join trust t on t.agent_id = a.id
             left join task_type tt on tt.id = t.task_type_id
            where a.company_id = $1 and not a.retired and a.name is not null
            order by a.kind, a.created_at`, [cid]),
    query(`select (select count(*)::int from brief where company_id = $1 and state = 'completed') as briefs_done,
                  (select coalesce(max(n), 0)::int from (select count(*) as n from event
                     where company_id = $1 and kind = 'task.handed_off' group by details->>'type') h) as most_handed_off_one_type,
                  (select count(distinct (ts at time zone $2)::date)::int from event
                     where company_id = $1 and actor_type = 'member') as active_days`, [cid, company.timezone || 'UTC']),
    // Brief and Load Map events carry what they were about, so Chief never has to guess which
    // brief "Brief drafted" means (it once matched one to a brief that did not exist).
    query(`select e.kind, e.ts, coalesce(b.goal, li.title) as about
             from event e
             left join brief b on e.subject_type = 'brief' and b.id = e.subject_id and b.company_id = e.company_id
             left join load_item li on e.subject_type = 'load_item' and li.id = e.subject_id and li.company_id = e.company_id
            where e.company_id = $1 and e.kind = any($2)
            order by e.id desc limit $3`, [cid, Object.keys(EVENT_LABEL), EVENTS_SHOWN]),
    companySpend(company),
  ]);
  return {
    needs_you: items.rows.map((r) => ({ kind: r.kind, title: r.title })),
    agents: agents.rows.map((r) => ({
      name: r.name, role: r.kind === 'chief' ? 'chief' : (r.specialist ? 'specialist' : 'worker'),
      task: r.task_label || null, rung: r.rung || null, streak: Number.isInteger(r.streak) ? r.streak : null,
    })),
    progress: progress.rows[0],
    recent: recent.rows.map((e) => ({ what: EVENT_LABEL[e.kind], about: e.about || null, when: ago(e.ts) })),
    spend,
  };
}

/** The context Chief gets with every chat message (P1.3). */
export async function chatContext(company, owner, stage, { dailyOpen = false } = {}) {
  const cid = company.id;
  const { rows: [ctx] } = await query(
    `select (select count(*)::int from needs_you where company_id = $1 and state = 'open') as inbox_open,
            (select goal from brief where company_id = $1 and state <> 'discarded' order by created_at desc limit 1) as brief_goal,
            (select say from offer where company_id = $1 and status = 'open' order by created_at desc limit 1) as open_offer,
            exists (select 1 from brief where company_id = $1 and standing and state in ('confirmed', 'completed')) as standing`,
    [cid]);
  const { rows: mods } = await query('select module, status from module_state where company_id = $1', [cid]);
  const modules = Object.fromEntries(mods.map((m) => [m.module, m.status]));
  // The briefs that exist, newest first. The prompt tells Chief this list is the whole truth.
  const { rows: briefRows } = await query(
    `select goal, state, created_at from brief where company_id = $1 and state <> 'discarded'
      order by created_at desc limit $2`, [cid, BRIEFS_SHOWN]);
  return {
    stage,
    inbox_open: ctx.inbox_open,
    brief_goal: ctx.brief_goal || '',
    briefs: briefRows.map((b) => ({ goal: b.goal || '', state: b.state, when: ago(b.created_at) })),
    day: dayNumber(company, owner),
    modules,
    open_offer: ctx.open_offer || null,
    standing: ctx.standing === true,
    load_map_counts: modules.load_map === 'unlocked' ? await loadMapCounts(cid) : null,
    daily_question_open: dailyOpen === true,
    ...(await situation(company)),
  };
}

/** Posts the owner's message and starts Chief's reply in the background. */
export async function startChat({ companyId, memberId, text, stage, dailyOpen = false }) {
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
    track(reply({ companyId, memberId, text, stage, past, threadId, messageId, dailyOpen }), 'chat');
  } catch (err) {
    releaseChief(companyId);
    throw err;
  }
}

const CHAT_TURNS_WITH_SEARCH = 6;

/**
 * Whether Chief may search the web in chat: the company's Web search switch and the config's
 * `chief.web_search` must both be on, with a per-run limit from `chief.max_web_searches`.
 */
export function chiefSearch(company) {
  const max = Number(config.chief?.max_web_searches);
  const on = company?.web_search === true && config.chief?.web_search === true && Number.isInteger(max) && max > 0;
  return { on, max: on ? Math.min(max, 10) : 0 };
}

/** The slice of the company's framework the guide needs: what earns each module, and the first offer day. */
function guideFramework(company) {
  try {
    const fw = frameworkFor(company);
    return {
      limits: { first_offer_day: fw.limits?.first_offer_day, promote_streak: config.trust?.promote_streak },
      // A piece that cannot open here (Gmail and Drive without the Google setup) is left out, so
      // Chief never promises it; the guide's Google paragraph says what it needs instead.
      unlocks: (fw.unlocks || []).filter((u) => moduleAvailable(company, u.module)).map((u) => ({ title: u.title, hint: u.hint })),
    };
  } catch (err) {
    console.error('[chat] framework not readable:', err.message);
    return null;
  }
}

/**
 * What Chief may know about Google for this company: set up on this computer or not, and the
 * connection's state. Never the email and never a token.
 */
export async function chatGoogle(company) {
  const g = await googleState(company);
  return {
    set_up: googleConfigured(),
    highsignal: isHighSignal(company),
    unlocked: Boolean(g?.unlocked),
    status: g?.status || 'none',
  };
}

/**
 * The fixed line added when the owner asks for Gmail and Drive and it cannot open here: the
 * one-time setup, or the High Signal sample. Rules lead: the server says it, not the model.
 */
export function googleUnavailableLine(company) {
  if (isHighSignal(company)) return HIGHSIGNAL_MESSAGE;
  return NOT_CONFIGURED_MESSAGE;
}

/** unlock_request from the run: the validated value when shapes.js passes it on, else the raw output. */
function unlockRequest(r) {
  const v = r.value?.unlock_request ?? r.result?.structured?.unlock_request ?? null;
  return UNLOCKABLE.includes(v) ? v : null;
}

async function reply({ companyId, memberId, text, stage, past, threadId, messageId, dailyOpen }) {
  let body;
  let kind = 'text';
  let chief;
  let company;
  let requested = null;
  try {
    company = await getCompanyById(companyId);
    ({ chief } = await getAgents(companyId));
    const owner = await getOwner(companyId);
    const context = await chatContext(company, owner, stage, { dailyOpen });
    const maxSentences = replyCap(text);
    const search = chiefSearch(company);
    const r = await runAgent({
      company, agent: chief,
      purpose: 'chief_chat',
      rung: 'none',
      input: {
        owner_name: owner?.name || '', chief_name: chief.name, company_name: company.name,
        red_lines: company.red_lines || [],
        history: past, text, context, max_sentences: maxSentences,
        framework: guideFramework(company),
        // web_search here is whether Chief itself may search in this run (the gate reads it);
        // company_web_search is the company's switch, for the guide.
        company_web_search: company.web_search === true,
        web_search: search.on,
        max_web_searches: search.max,
        // The owner's standing rules for Chief (Phase 1.6), passed as data.
        rules: await chiefRules(companyId, chief.id),
        // Phase 1.7: whether Google is set up and connected. No email, no token.
        google: await chatGoogle(company),
      },
      // A chat run belongs to no task or brief; it answers the owner's message.
      subject: { type: 'message', id: messageId },
      // Searching takes turns: a search, maybe another, then the answer.
      maxTurns: search.on ? CHAT_TURNS_WITH_SEARCH : 2,
      validate: validateChatReply,
    });
    if (r.status === 'ok') {
      // The prompt asks for the cap; the server enforces it, so a long answer never reaches the thread.
      body = trimSentences(r.value.reply, maxSentences);
      requested = unlockRequest(r);
      // Gmail and Drive cannot open without the Google setup, or in the High Signal sample: say so
      // plainly, in fixed words, instead of unlocking.
      if (requested === 'google' && !googleAvailable(company)) {
        requested = null;
        const why = googleUnavailableLine(company);
        if (!body.includes(isHighSignal(company) ? why : SETUP_DOC)) body = `${body} ${why}`;
      }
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
