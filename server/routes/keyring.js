// Keyring API: list grants and revoke one. The credential never leaves the server.
import express from 'express';
import { HttpError, uuidParam } from './http.js';
import { keyringUnlocked, listGrants, revokeGrant } from '../flow/keyring.js';

const locked = () => new HttpError(403, 'locked', 'The Keyring is not unlocked yet.');

export function keyringRouter() {
  const router = express.Router();

  router.get('/keyring', async (req, res) => {
    if (!(await keyringUnlocked(req.session.company_id))) throw locked();
    res.json({ grants: await listGrants(req.session.company_id) });
  });

  router.post('/keyring/:id/revoke', async (req, res) => {
    const id = uuidParam(req.params.id);
    if (!(await keyringUnlocked(req.session.company_id))) throw locked();
    res.json(await revokeGrant({ companyId: req.session.company_id, memberId: req.session.member_id, grantId: id }));
  });

  return router;
}
