import { Router } from 'express';
import { getBrief, editBrief, confirmBrief } from '../flow/brief.js';
import { briefShape } from '../flow/state.js';
import { validateBriefPatch } from '../flow/shapes.js';
import { bodyObject, uuidParam, badRequest } from './http.js';

export function briefsRouter() {
  const router = Router();

  router.get('/briefs/:id', async (req, res) => {
    const brief = await getBrief(req.session.company_id, uuidParam(req.params.id));
    res.json({ brief: briefShape(brief) });
  });

  router.patch('/briefs/:id', async (req, res) => {
    const id = uuidParam(req.params.id);
    const v = validateBriefPatch(bodyObject(req));
    if (!v.ok) throw badRequest(v.message);
    const brief = await editBrief({ companyId: req.session.company_id, memberId: req.session.member_id, briefId: id, fields: v.value });
    res.json({ brief: briefShape(brief) });
  });

  router.post('/briefs/:id/confirm', async (req, res) => {
    const id = uuidParam(req.params.id);
    const tasks = await confirmBrief({ companyId: req.session.company_id, memberId: req.session.member_id, briefId: id });
    res.json({ ok: true, tasks });
  });

  return router;
}
