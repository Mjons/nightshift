// The Claude connection (CONTRACTS K.1 to K.3): check it, open Claude Code's sign-in, and the
// test-mode switch. Owner session and the CSRF header are checked by the app before these run.
import express from 'express';
import { badRequest, bodyObject } from './http.js';
import { getCompanyById } from '../flow/company.js';
import { track } from '../flow/background.js';
import { simulateMode } from '../flow/runs.js';
import { runCheck, checkRunning, connectClaude, setTestMode, claudeState } from '../flow/claude.js';

export function claudeRouter() {
  const router = express.Router();

  // Waits for the check (at most about a minute) and answers with the new status, so the panel can
  // say "answered, about $0.0004 of plan credit" straight away. Other pages see "checking".
  router.post('/claude/check', async (req, res) => {
    const body = bodyObject(req);
    const depth = body.depth === undefined ? 'light' : body.depth;
    if (depth !== 'light' && depth !== 'full') throw badRequest('depth must be "light" or "full".');
    const company = await getCompanyById(req.session.company_id);
    const result = await runCheck(company, { depth, memberId: req.session.member_id });
    res.json({ check: { depth, cost_usd: result.cost_usd, answered: result.answered }, claude: await claudeState(company) });
  });

  router.post('/claude/connect', async (req, res) => {
    const out = await connectClaude({ companyId: req.session.company_id, memberId: req.session.member_id });
    res.json(out);
  });

  router.post('/claude/test-mode', async (req, res) => {
    const body = bodyObject(req);
    if (typeof body.on !== 'boolean') throw badRequest('on must be true or false.');
    await setTestMode({ companyId: req.session.company_id, memberId: req.session.member_id, on: body.on });
    const company = await getCompanyById(req.session.company_id);
    // Leaving test mode: the start-up check was skipped while it was on, so find out now, in the
    // background, whether real runs would work.
    if (!body.on && !simulateMode(company) && !checkRunning(company.id)) {
      track(runCheck(company, { depth: 'light' }).catch((err) => {
        if (err?.code !== 'busy') throw err;
      }), 'claude-check');
    }
    res.json({ claude: await claudeState(company) });
  });

  return router;
}
