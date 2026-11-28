// Standing briefs keep picking up new work: every new applicant without a task gets one, handed to
// the type's specialist (or the brief's worker). The applications database is read only through
// samplePool() (the SELECT-only role); nothing here writes to it.
import { query, tx, samplePool } from '../db/pool.js';
import { config } from '../config.js';
import { logEvent } from '../events/log.js';
import { now } from '../clock.js';
import { kickQueue } from './queue.js';
import { usesSampleData, isArchived } from './company.js';

const scrub = (s) => String(s ?? '').replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[url]');

/** -> number of tasks added */
export async function pollStanding(company) {
  // Standing applicant briefs belong to the High Signal sample. Any other company never reads
  // the sample applications database, not even to find out there is nothing to do.
  if (!(await usesSampleData(company))) return 0;
  // M.3: an archived company does nothing.
  if (await isArchived(company.id)) return 0;
  const { rows: briefs } = await query(
    `select b.id, b.task_type_id, b.worker_agent_id, tt.key as type_key, tt.specialist_agent_id
       from brief b join task_type tt on tt.id = b.task_type_id
      where b.company_id = $1 and b.standing = true and b.state in ('confirmed', 'completed')
        and tt.key = 'applicant_review'
      order by b.created_at desc, b.id`, [company.id]);
  if (!briefs.length) return 0;

  // Read the source outside our transaction: it is another database and must not hold our locks.
  const limit = Number(config.applicant_review?.max_applicants_per_brief) || 10;
  let applicants;
  try {
    ({ rows: applicants } = await samplePool().query(
      `select id, full_name from applicant where status = 'new' order by submitted_at, id limit $1`, [limit * 5]));
  } catch (err) {
    console.error(`[standing] applicant list unavailable: ${scrub(err?.code || err?.message)}`);
    return 0;
  }
  if (!applicants.length) return 0;

  const added = await tx(async (client) => {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', ['standing:' + company.id]);
    const { rows: fallback } = await client.query(
      `select id from agent where company_id = $1 and kind = 'worker' and playbook = 'applicant-review'
          and not retired
        order by created_at limit 1`, [company.id]);
    let n = 0;
    const base = now().getTime();
    for (const brief of briefs) {
      const agentId = brief.specialist_agent_id || brief.worker_agent_id || fallback[0]?.id;
      if (!agentId) continue;
      const { rows: existing } = await client.query(
        `select subject_ref from task where company_id = $1 and task_type_id = $2 and subject_ref = any($3)`,
        [company.id, brief.task_type_id, applicants.map((a) => a.id)]);
      const have = new Set(existing.map((r) => r.subject_ref));
      for (const a of applicants) {
        if (have.has(a.id) || n >= limit) continue;
        // A millisecond apart, so the queue (oldest first) follows the applicant order.
        const { rows: [task] } = await client.query(
          `insert into task (company_id, brief_id, task_type_id, owner_agent_id, subject_ref, subject_label, created_at)
           values ($1, $2, $3, $4, $5, $6, $7) returning id`,
          [company.id, brief.id, brief.task_type_id, agentId, a.id, a.full_name, new Date(base + n)]);
        await logEvent({
          company_id: company.id, actor_type: 'system', kind: 'task.created',
          subject_type: 'task', subject_id: task.id, details: { type: brief.type_key, subject_ref: a.id },
        }, client);
        await logEvent({
          company_id: company.id, actor_type: 'system', kind: 'task.handed_off',
          subject_type: 'task', subject_id: task.id, details: { type: brief.type_key, agent_id: agentId, standing: true },
        }, client);
        have.add(a.id);
        n++;
      }
    }
    return n;
  });
  if (added > 0) kickQueue(company.id);
  return added;
}
