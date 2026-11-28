// Companies under the one owner login (CONTRACTS M.2): list, make, switch, archive, restore.
// Owner session and the CSRF header are checked by the app before these run.
import { Router } from 'express';
import { parseSetupCompany } from '../flow/company-setup.js';
import { listCompanies, createCompany, switchCompany, archiveCompany, restoreCompany } from '../flow/companies.js';
import { bodyObject, uuidParam } from './http.js';

export function companiesRouter() {
  const router = Router();

  router.get('/companies', async (req, res) => {
    res.json({ companies: await listCompanies(req.session) });
  });

  router.post('/companies', async (req, res) => {
    const body = bodyObject(req);
    // Same company part as first-run setup (C.1). The folder check reads the disk, so it runs
    // before the transaction opens.
    const setup = parseSetupCompany(body.company !== undefined ? body.company : body);
    const { company } = await createCompany({ session: req.session, setup });
    const session = { ...req.session, company_id: company.id };
    res.status(201).json({ company, companies: await listCompanies(session) });
  });

  router.post('/companies/:id/switch', async (req, res) => {
    res.json(await switchCompany({ session: req.session, companyId: uuidParam(req.params.id) }));
  });

  router.post('/companies/:id/archive', async (req, res) => {
    res.json(await archiveCompany({ session: req.session, companyId: uuidParam(req.params.id) }));
  });

  router.post('/companies/:id/restore', async (req, res) => {
    res.json(await restoreCompany({ session: req.session, companyId: uuidParam(req.params.id) }));
  });

  return router;
}
