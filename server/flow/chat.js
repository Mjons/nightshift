// Free chat with Chief once the brief exists. One reply at a time per company: a second message
// while Chief is still answering gets 409 busy rather than a queue of half-answered questions.
import { query, tx } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { conflict } from '../routes/http.js';
import { getCompanyById, getAgents, getOwner, getThreadId, postMessage } from './company.js';
import { runAgent, AUTH_MESSAGE } from './runs.js';
import { validateChatReply } from './shapes.js';
import { track } from './background.js';

const HISTORY = 20;
const pending = new Set();

export const chatPending = (companyId) => pending.has(companyId);

async function history(companyId) {
  const { rows } = await query(
    `select author_type, body from message
      where company_id = $1 and kind in ('text', 'brief_card') and author_type in ('member', 'agent')
      order by created_at desc limit $2`, [companyId, HISTORY]);
  return rows.reverse().map((m) => ({ author: m.author_type === 'member' ? 'owner' : 'chief', body: m.body }));
}

/** Posts the owner's message and starts Chief's reply in the background. */
export async function startChat({ companyId, memberId, text, stage }) {
  if (pending.has(companyId)) throw conflict('busy', 'Chief is still answering.');
  // Claim the slot before the first await so two requests cannot both get past the check.
  pending.add(companyId);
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
    track(reply({ companyId, text, stage, past, threadId, messageId }), 'chat');
  } catch (err) {
    pending.delete(companyId);
    throw err;
  }
}

async function reply({ companyId, text, stage, past, threadId, messageId }) {
  let body;
  let kind = 'text';
  let chief;
  try {
    const company = await getCompanyById(companyId);
    ({ chief } = await getAgents(companyId));
    const owner = await getOwner(companyId);
    const { rows: [ctx] } = await query(
      `select (select count(*)::int from needs_you where company_id = $1 and state = 'open') as inbox_open,
              (select goal from brief where company_id = $1 and state <> 'discarded' order by created_at desc limit 1) as brief_goal`,
      [companyId]);
    const r = await runAgent({
      company, agent: chief,
      purpose: 'chief_chat',
      rung: 'none',
      input: {
        owner_name: owner?.name || '', chief_name: chief.name, company_name: company.name,
        history: past, text,
        context: { stage, inbox_open: ctx.inbox_open, brief_goal: ctx.brief_goal || '' },
      },
      // A chat run belongs to no task or brief; it answers the owner's message.
      subject: { type: 'message', id: messageId },
      maxTurns: 2,
      validate: validateChatReply,
    });
    if (r.status === 'ok') {
      body = r.value.reply;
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
  // Clear the flag before logging, so the refetch triggered by the event sees chat_pending false.
  pending.delete(companyId);
  if (!chief) return;
  await tx(async (client) => {
    const msg = await postMessage(client, { companyId, authorType: 'agent', authorId: chief.id, kind, body });
    await logEvent({
      company_id: companyId, actor_type: 'agent', actor_id: chief.id,
      kind: 'message.posted', subject_type: 'message', subject_id: msg.id, details: { thread_id: threadId },
    }, client);
  });
}
