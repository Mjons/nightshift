// Drafts you can use (Phase 1.5).
// Copy and Save to folder work on every draft page from the first draft, so they are not gated.
// The Drafts list is a module: 403 locked until the owner earns it or asks for it.
import express from 'express';
import { draftText, exportDraft, logCopied, listDrafts, draftsStatus, LIST_FILTERS, SEARCH_MAX } from '../flow/drafts.js';
import { HttpError, badRequest, uuidParam } from './http.js';

async function requireUnlocked(req) {
  if ((await draftsStatus(req.session.company_id)) !== 'unlocked') {
    throw new HttpError(403, 'locked', 'The Drafts list is not open yet.');
  }
}

/** A query string value: one string, or undefined. Repeated keys arrive as a list and are refused. */
function qs(req, key) {
  const v = req.query[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw badRequest(`${key} must be given once.`);
  return v;
}

function whole(v, key, { min, max }) {
  if (v === undefined || v === '') return undefined;
  if (!/^\d{1,6}$/.test(v)) throw badRequest(`${key} must be a whole number.`);
  const n = Number(v);
  if (n < min || n > max) throw badRequest(`${key} must be from ${min} to ${max}.`);
  return n;
}

export function draftsRouter() {
  const router = express.Router();

  // Copy: the draft as readable text, from the same renderer Save to folder uses.
  router.get('/inbox/:id/text', async (req, res) => {
    res.json(await draftText(req.session.company_id, uuidParam(req.params.id)));
  });

  // Copy worked in the browser: a person's action, so it goes in the log (Phase 1.7).
  router.post('/inbox/:id/copied', async (req, res) => {
    const itemId = uuidParam(req.params.id);
    res.json(await logCopied({ companyId: req.session.company_id, memberId: req.session.member_id, itemId }));
  });

  // Save to folder. Only this route writes a draft file: the owner's own button press, behind the
  // session and the X-Nightshift header like every other write.
  router.post('/inbox/:id/export', async (req, res) => {
    const itemId = uuidParam(req.params.id);
    res.json(await exportDraft({ companyId: req.session.company_id, memberId: req.session.member_id, itemId }));
  });

  router.get('/drafts', async (req, res) => {
    await requireUnlocked(req);
    const q = qs(req, 'q') ?? '';
    if (q.length > SEARCH_MAX) throw badRequest(`q can be at most ${SEARCH_MAX} characters.`);
    const filter = qs(req, 'filter') || 'all';
    if (!LIST_FILTERS.includes(filter)) throw badRequest('filter must be all, waiting, approved or sent_back.');
    const limit = whole(qs(req, 'limit'), 'limit', { min: 1, max: 100 });
    const offset = whole(qs(req, 'offset'), 'offset', { min: 0, max: 100000 });
    res.json(await listDrafts(req.session.company_id, { q, filter, limit, offset }));
  });

  return router;
}
