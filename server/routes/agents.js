// Agent settings (Phase 1.6). Every route reads the session's company: an agent id from another
// company, or a retired agent, is a 404. Writes need the X-Nightshift header like every write.
// Every write answers with the fresh settings view, the same shape as the GET.
import express from 'express';
import {
  agentSettings, updateAgent, addOwnerRule, removeOwnerRule, removeLesson, ownerDemote,
} from '../flow/agent-settings.js';
import { RULE_MAX } from '../flow/rules.js';
import { badRequest, bodyObject, notFound, str, uuidParam } from './http.js';

const PATCH_KEYS = new Set(['name', 'model']);
const TYPE_KEY = /^[a-z0-9_]{1,60}$/;

export function agentsRouter() {
  const router = express.Router();
  const ids = (req) => ({ companyId: req.session.company_id, memberId: req.session.member_id, agentId: uuidParam(req.params.id) });

  router.get('/agents/:id', async (req, res) => {
    const { companyId, agentId } = ids(req);
    res.json(await agentSettings(companyId, agentId));
  });

  router.patch('/agents/:id', async (req, res) => {
    const base = ids(req);
    const body = bodyObject(req);
    for (const k of Object.keys(body)) if (!PATCH_KEYS.has(k)) throw badRequest(`${k} cannot be changed here.`);
    if (body.name === undefined && body.model === undefined) throw badRequest('Send a name or a model.');
    // The name is checked in full (length, one line, not taken) by the same rule the Roster uses.
    const name = body.name === undefined ? undefined : body.name;
    const model = body.model === undefined ? undefined : body.model;
    res.json(await updateAgent({ ...base, name, model }));
  });

  router.post('/agents/:id/rules', async (req, res) => {
    const base = ids(req);
    const body = bodyObject(req);
    // Length and tidying are checked in rules.js (after spaces are made single); this only caps the raw size.
    const text = str(body, 'text', { max: RULE_MAX * 4 });
    let typeKey = null;
    if (body.type_key !== undefined && body.type_key !== null && body.type_key !== '') {
      if (typeof body.type_key !== 'string' || !TYPE_KEY.test(body.type_key)) throw badRequest('type_key is not a kind of work.');
      typeKey = body.type_key;
    }
    res.status(201).json(await addOwnerRule({ ...base, text, typeKey }));
  });

  router.post('/agents/:id/rules/:ruleId/remove', async (req, res) => {
    const base = ids(req);
    res.json(await removeOwnerRule({ ...base, ruleId: uuidParam(req.params.ruleId) }));
  });

  router.post('/agents/:id/lessons/remove', async (req, res) => {
    const base = ids(req);
    const body = bodyObject(req);
    const index = body.index === undefined || body.index === null ? undefined : body.index;
    if (index !== undefined && !Number.isInteger(index)) throw badRequest('index must be a whole number.');
    const text = body.text === undefined || body.text === null ? undefined : body.text;
    if (text !== undefined && typeof text !== 'string') throw badRequest('text must be text.');
    res.json(await removeLesson({ ...base, index, text }));
  });

  router.post('/agents/:id/trust/:typeKey/demote', async (req, res) => {
    const base = ids(req);
    const typeKey = req.params.typeKey;
    if (!TYPE_KEY.test(typeKey)) throw notFound();
    res.json(await ownerDemote({ ...base, typeKey }));
  });

  return router;
}
