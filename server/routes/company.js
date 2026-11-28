// The owner's settings for the current company after setup: its name, what it does, the red
// lines, web search and the folder agents may read. The template is set once, when it is made.
import { Router } from 'express';
import { tx } from '../db/pool.js';
import { parseCompanyPatch, updateCompany, companyShape } from '../flow/company-setup.js';
import { bodyObject } from './http.js';

export function companyRouter() {
  const router = Router();

  router.patch('/company', async (req, res) => {
    // The folder check reads the disk, so it runs before the transaction opens.
    const patch = parseCompanyPatch(bodyObject(req));
    const { company_id: companyId, member_id: memberId } = req.session;
    const row = await tx((client) => updateCompany(client, { companyId, memberId, patch }));
    res.json({ company: companyShape(row) });
  });

  return router;
}
