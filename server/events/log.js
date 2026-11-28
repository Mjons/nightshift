// The one log. Every action by a person or an agent goes through logEvent.
// This is the only module that writes to the event table, and it only ever inserts.
import { EventEmitter } from 'node:events';
import { query } from '../db/pool.js';
import { now } from '../clock.js';

/** Emits 'event' with the inserted row. The live-update stream listens here. */
export const bus = new EventEmitter();
bus.setMaxListeners(100);

// ts comes from the clock (not the database default) so a fake clock moves the log too.
const COLUMNS = [
  'ts', 'company_id', 'actor_type', 'actor_id', 'kind', 'subject_type', 'subject_id', 'details',
  'model', 'tokens_in', 'tokens_out', 'tokens_cache_read', 'tokens_cache_write', 'cost_usd',
];

/**
 * @param {object} e  company_id, actor_type ('member'|'agent'|'system'), kind are required.
 * @param {object} [client]  pass a transaction client to log inside that transaction.
 */
export async function logEvent(e, client) {
  if (!e.company_id || !e.actor_type || !e.kind) {
    throw new Error('logEvent needs company_id, actor_type and kind');
  }
  const values = COLUMNS.map((c) => {
    if (c === 'details') return JSON.stringify(e.details ?? {});
    if (c === 'ts') return e.ts ?? now();
    return e[c] ?? null;
  });
  const placeholders = COLUMNS.map((_, i) => `$${i + 1}`).join(', ');
  const run = client ? client.query.bind(client) : query;
  const { rows } = await run(
    `insert into event (${COLUMNS.join(', ')}) values (${placeholders}) returning *`,
    values,
  );
  const row = rows[0];
  // Emit after the insert. If we are inside a transaction the listener may see it slightly early; listeners only refetch.
  setImmediate(() => bus.emit('event', row));
  return row;
}
