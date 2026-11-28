// Read-only endpoints: state, the thread, and the event log.
import { Router } from 'express';
import { query } from '../db/pool.js';
import { requireSession } from '../auth/middleware.js';
import { buildState } from '../flow/state.js';
import { getThreadId } from '../flow/company.js';
import { badRequest } from './http.js';

const num = (v) => (v === null || v === undefined ? null : Number(v));

export function readRouter() {
  const router = Router();

  router.get('/state', async (req, res) => {
    res.json(await buildState(req.session));
  });

  router.get('/thread', requireSession, async (req, res) => {
    const cid = req.session.company_id;
    const threadId = await getThreadId(cid);
    const { rows } = await query(
      `select msg.id, msg.author_type, msg.author_id,
              case when msg.author_type = 'member' then m.name
                   when msg.author_type = 'agent' then coalesce(a.name, case when a.kind = 'chief' then 'Chief' end)
              end as author_name,
              msg.kind, msg.body, msg.meta, msg.created_at
         from message msg
         left join member m on msg.author_type = 'member' and m.id = msg.author_id
         left join agent a on msg.author_type = 'agent' and a.id = msg.author_id
        where msg.company_id = $1 and msg.thread_id = $2
        order by msg.created_at, msg.id`,
      [cid, threadId]);
    res.json({ thread_id: threadId, messages: rows });
  });

  router.get('/events', requireSession, async (req, res) => {
    let limit = 100;
    if (req.query.limit !== undefined) {
      limit = Number(req.query.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw badRequest('limit must be a whole number from 1 to 500.');
    }
    const { rows } = await query(
      `select e.id, e.ts, e.actor_type,
              case when e.actor_type = 'member' then m.name
                   when e.actor_type = 'agent' then coalesce(a.name, case when a.kind = 'chief' then 'Chief' end)
                   else 'Nightshift'
              end as actor_name,
              e.kind, e.subject_type, e.details, e.model, e.tokens_in, e.tokens_out, e.cost_usd
         from event e
         left join member m on e.actor_type = 'member' and m.id = e.actor_id
         left join agent a on e.actor_type = 'agent' and a.id = e.actor_id
        where e.company_id = $1
        order by e.id desc
        limit $2`,
      [req.session.company_id, limit]);
    res.json({ events: rows.map((r) => ({ ...r, id: Number(r.id), cost_usd: num(r.cost_usd) })) });
  });

  return router;
}
