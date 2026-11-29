import { Router } from 'express';
import { listInbox, getInboxItem, resolveItem } from '../flow/inbox.js';
import { badRequest, bodyObject, uuidParam, str } from './http.js';

export function inboxRouter() {
  const router = Router();

  router.get('/inbox', async (req, res) => {
    res.json({ items: await listInbox(req.session.company_id) });
  });

  router.get('/inbox/:id', async (req, res) => {
    res.json(await getInboxItem(req.session.company_id, uuidParam(req.params.id)));
  });

  router.post('/inbox/:id/resolve', async (req, res) => {
    const id = uuidParam(req.params.id);
    const body = bodyObject(req);
    const action = str(body, 'action', { max: 40, singleLine: true });
    // edited_result and note are checked per action inside resolveItem, where the item kind is known.
    // always: the send-back's "Always do this" switch (Phase 1.6).
    if (body.always !== undefined && typeof body.always !== 'boolean') throw badRequest('always must be true or false.');
    await resolveItem({
      companyId: req.session.company_id, memberId: req.session.member_id, itemId: id,
      action, edited_result: body.edited_result, note: body.note, always: body.always === true,
    });
    res.json({ ok: true });
  });

  return router;
}
