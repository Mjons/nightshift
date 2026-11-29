// Talking to Chief: naming it, answering its first question, answering the daily question,
// then free chat.
import { Router } from 'express';
import { tx } from '../db/pool.js';
import { logEvent } from '../events/log.js';
import { computeStage } from '../flow/state.js';
import { postMessage } from '../flow/company.js';
import { answerQuestion } from '../flow/brief.js';
import { startChat, chatPending, endsWithQuestion } from '../flow/chat.js';
import { QUESTION, dailyQuestionOpen, answerDaily } from '../flow/daily.js';
import { bodyObject, str, conflict } from './http.js';

export { QUESTION };
export const namedLine = (name) => `${name}. Good. ${QUESTION}`;

const CHAT_STAGES = new Set(['brief_review', 'working', 'results']);

export function chiefRouter() {
  const router = Router();

  router.post('/chief/name', async (req, res) => {
    const name = str(bodyObject(req), 'name', { max: 24, singleLine: true });
    const { company_id: cid, member_id: mid } = req.session;
    const { stage } = await computeStage(cid, req.session);
    if (stage !== 'name_chief') throw conflict('wrong_stage', 'Chief already has a name.');
    await tx(async (client) => {
      // "name is null" in the update makes a double submit harmless: only one can win.
      const { rows: [chief] } = await client.query(
        `update agent set name = $2 where company_id = $1 and kind = 'chief' and name is null returning id`, [cid, name]);
      if (!chief) throw conflict('wrong_stage', 'Chief already has a name.');
      await logEvent({
        company_id: cid, actor_type: 'member', actor_id: mid,
        kind: 'chief.named', subject_type: 'agent', subject_id: chief.id, details: { name },
      }, client);
      await postMessage(client, { companyId: cid, authorType: 'agent', authorId: chief.id, body: namedLine(name) });
      await logEvent({
        company_id: cid, actor_type: 'agent', actor_id: chief.id,
        kind: 'chief.asked', details: { question: QUESTION },
      }, client);
    });
    res.json({ ok: true });
  });

  router.post('/chief/message', async (req, res) => {
    const text = str(bodyObject(req), 'text', { max: 2000 });
    const { company_id: cid, member_id: mid } = req.session;
    const { stage } = await computeStage(cid, req.session);
    if (stage === 'ask') {
      await answerQuestion({ companyId: cid, memberId: mid, text });
    } else if (CHAT_STAGES.has(stage) && endsWithQuestion(text) && await dailyQuestionOpen(cid)) {
      // A question while the daily question is open is answered, not filed as the daily answer.
      // The daily question stays open (rule: a message ending in "?" is a question).
      if (chatPending(cid)) throw conflict('busy', 'Chief is busy. Try again in a moment.');
      await startChat({ companyId: cid, memberId: mid, text, stage, dailyOpen: true });
    } else if (stage === 'drafting' && endsWithQuestion(text) && await dailyQuestionOpen(cid)) {
      // Chief is drafting a brief and cannot chat; a question is never filed as the daily answer.
      throw conflict('busy', 'Chief is busy. Try again in a moment.');
    } else if (stage !== 'name_chief' && await dailyQuestionOpen(cid)) {
      // The daily answer does not wait on a brief being drafted; it only needs Chief free.
      if (chatPending(cid)) throw conflict('busy', 'Chief is busy. Try again in a moment.');
      await answerDaily({ companyId: cid, memberId: mid, text });
    } else if (stage === 'drafting' || (CHAT_STAGES.has(stage) && chatPending(cid))) {
      throw conflict('busy', 'Chief is busy. Try again in a moment.');
    } else if (CHAT_STAGES.has(stage)) {
      await startChat({ companyId: cid, memberId: mid, text, stage });
    } else {
      throw conflict('wrong_stage', 'Chief is not ready for messages yet.');
    }
    res.status(202).json({ ok: true });
  });

  return router;
}
