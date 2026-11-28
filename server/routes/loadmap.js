// The Load Map (403 locked until the module is unlocked) and the agent list.
import express from 'express';
import { listItems, addItem, updateItem, handOffItem, loadMapStatus, BUCKETS, TITLE_MAX, DETAIL_MAX } from '../flow/loadmap.js';
import { listAgents } from '../flow/work-state.js';
import { HttpError, bodyObject, str, uuidParam, badRequest } from './http.js';

async function requireUnlocked(req) {
  if ((await loadMapStatus(req.session.company_id)) !== 'unlocked') {
    throw new HttpError(403, 'locked', 'The Load Map is not unlocked yet.');
  }
}

const PATCH_KEYS = new Set(['bucket', 'title', 'detail', 'state']);

function readPatch(body) {
  for (const k of Object.keys(body)) if (!PATCH_KEYS.has(k)) throw badRequest(`${k} cannot be changed.`);
  const patch = {};
  if (body.bucket !== undefined) {
    if (!BUCKETS.includes(body.bucket)) throw badRequest('bucket must be keep, hand_off or undecided.');
    patch.bucket = body.bucket;
  }
  if (body.title !== undefined) patch.title = str(body, 'title', { max: TITLE_MAX, singleLine: true });
  if (body.detail !== undefined) patch.detail = str(body, 'detail', { min: 0, max: DETAIL_MAX });
  if (body.state !== undefined) {
    if (body.state !== 'dropped') throw badRequest('state can only be set to dropped.');
    patch.state = 'dropped';
  }
  if (!Object.keys(patch).length) throw badRequest('Send at least one change.');
  return patch;
}

export function loadMapRouter() {
  const router = express.Router();

  router.get('/loadmap', async (req, res) => {
    await requireUnlocked(req);
    res.json({ items: await listItems(req.session.company_id) });
  });

  router.post('/loadmap/items', async (req, res) => {
    await requireUnlocked(req);
    const body = bodyObject(req);
    const title = str(body, 'title', { max: TITLE_MAX, singleLine: true });
    const detail = str(body, 'detail', { min: 0, max: DETAIL_MAX, required: false }) ?? '';
    const item = await addItem({ companyId: req.session.company_id, memberId: req.session.member_id, title, detail });
    res.status(201).json({ item });
  });

  router.patch('/loadmap/items/:id', async (req, res) => {
    await requireUnlocked(req);
    const itemId = uuidParam(req.params.id);
    const patch = readPatch(bodyObject(req));
    const item = await updateItem({ companyId: req.session.company_id, memberId: req.session.member_id, itemId, patch });
    res.json({ item });
  });

  router.post('/loadmap/items/:id/hand-off', async (req, res) => {
    await requireUnlocked(req);
    const itemId = uuidParam(req.params.id);
    const briefId = await handOffItem({ companyId: req.session.company_id, memberId: req.session.member_id, itemId });
    res.json({ brief_id: briefId });
  });

  router.get('/agents', async (req, res) => {
    res.json({ agents: await listAgents(req.session.company_id) });
  });

  return router;
}
