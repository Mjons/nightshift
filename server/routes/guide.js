// Offers, the Scoreboard and the boss.
import express from 'express';
import { query } from '../db/pool.js';
import { getCompanyById } from '../flow/company.js';
import { answerOffer } from '../guide/engine.js';
import { computeScore } from '../guide/score.js';
import { startBoss, endBossEarly, bossShape } from '../guide/boss.js';
import { HttpError, bodyObject, uuidParam, str, notFound } from './http.js';

export function guideRouter() {
  const router = express.Router();

  router.post('/offers/:id/answer', async (req, res) => {
    const offerId = uuidParam(req.params.id);
    const body = bodyObject(req);
    const answer = str(body, 'answer', { max: 20, singleLine: true });
    // The tweak is checked against the module's fields inside answerOffer, where they are known.
    await answerOffer({
      companyId: req.session.company_id, memberId: req.session.member_id,
      offerId, answer, tweak: body.tweak,
    });
    res.json({ ok: true });
  });

  router.get('/score', async (req, res) => {
    const cid = req.session.company_id;
    const { rows } = await query(
      `select status from module_state where company_id = $1 and module = 'scoreboard'`, [cid]);
    if (rows[0]?.status !== 'unlocked') {
      throw new HttpError(403, 'locked', 'The Scoreboard is not unlocked yet.');
    }
    const company = await getCompanyById(cid);
    if (!company) throw notFound();
    res.json(await computeScore(company));
  });

  router.post('/boss/start', async (req, res) => {
    const boss = await startBoss({ companyId: req.session.company_id, memberId: req.session.member_id });
    res.json({ boss: bossShape(boss) });
  });

  router.post('/boss/end', async (req, res) => {
    const boss = await endBossEarly({ companyId: req.session.company_id, memberId: req.session.member_id });
    res.json({ boss: bossShape(boss) });
  });

  return router;
}
