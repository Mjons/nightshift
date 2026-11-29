// The Google connection and the owner's two Google buttons (Phase 1.7).
//
// The callback is the one route here without a session: Google's redirect back is a cross-site
// navigation, and the session cookie is SameSite=Strict, so the browser does not send it. The
// callback is a GET (exempt from the X-Nightshift check) and does nothing without a valid, unexpired,
// unused state that the owner's own session made. Everything else needs the session, and writes
// need the X-Nightshift header, like every other route.
import express from 'express';
import { finishConnect, startConnect, disconnect, googleStatusFor, CALLBACK_REASONS } from '../flow/google.js';
import { putInGmailDrafts, saveToDrive } from '../flow/google-drafts.js';
import { bodyObject, uuidParam } from './http.js';

const one = (v) => (typeof v === 'string' ? v : undefined);

/** Mounted before the session check. */
export function googleCallbackRouter() {
  const router = express.Router();
  router.get('/connections/google/callback', async (req, res) => {
    let r;
    try {
      r = await finishConnect({ state: one(req.query.state), code: one(req.query.code), error: one(req.query.error) });
    } catch {
      r = { ok: false, reason: 'failed' };
    }
    const reason = r.ok ? 'connected' : CALLBACK_REASONS.includes(r.reason) ? r.reason : 'failed';
    // The code stays out of any Referer the app's own page might send.
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Cache-Control', 'no-store');
    res.redirect(303, `/?google=${reason}`);
  });
  return router;
}

/** Mounted after the session check. */
export function googleRouter() {
  const router = express.Router();

  router.get('/connections/google', async (req, res) => {
    res.json(await googleStatusFor(req.session.company_id));
  });

  router.post('/connections/google/start', async (req, res) => {
    res.json(await startConnect({ companyId: req.session.company_id, memberId: req.session.member_id }));
  });

  router.post('/connections/google/disconnect', async (req, res) => {
    res.json(await disconnect({ companyId: req.session.company_id, memberId: req.session.member_id }));
  });

  // Put in Gmail drafts: a draft in the owner's Gmail, never sent.
  router.post('/inbox/:id/gmail-draft', async (req, res) => {
    const itemId = uuidParam(req.params.id);
    const body = bodyObject(req);
    res.json(await putInGmailDrafts({ companyId: req.session.company_id, memberId: req.session.member_id, itemId, to: body.to }));
  });

  // Save to Drive: a Google Doc in the "Nightshift drafts" folder.
  router.post('/inbox/:id/drive', async (req, res) => {
    const itemId = uuidParam(req.params.id);
    res.json(await saveToDrive({ companyId: req.session.company_id, memberId: req.session.member_id, itemId }));
  });

  return router;
}
