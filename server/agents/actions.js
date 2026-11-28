// Action tools (P1.2, P1.3). An agent never holds a credential and never changes anything
// outside this process. An action tool only ASKS: it records { action, params } for the run's
// result, tells the parent over IPC, and answers the model that the request was noted. The
// server stores it as a pending_action and performs it later with a Keyring grant, or a person
// approves it in Needs You. Nothing in here touches any database.

export const MARK_REVIEWED = 'mark_reviewed';

function text(t, isError = false) {
  const out = { content: [{ type: 'text', text: t }] };
  if (isError) out.isError = true;
  return out;
}

/**
 * The handler behind mcp__highsignal__request_mark_reviewed.
 * @param {object} o
 * @param {string} o.applicantId  the applicant this run was given; the only id it may name
 * @param {(a: { action: string, params: object }) => void} o.record  adds to the RunResult's actions
 * @param {(msg: object) => void} [o.send]  IPC to the parent
 */
export function makeMarkReviewedHandler({ applicantId, record, send }) {
  let recorded = false;
  return async function requestMarkReviewed(args) {
    const id = args && typeof args.applicant_id === 'string' ? args.applicant_id : '';
    if (typeof applicantId !== 'string' || !applicantId || id !== applicantId) {
      // Not recorded. The id the model gave is not echoed back in full: it is untrusted text.
      return text('Refused: you may only ask this for the applicant you were given. Nothing was recorded.', true);
    }
    if (!recorded) {
      recorded = true;
      const entry = { action: MARK_REVIEWED, params: { applicant_id: applicantId } };
      try { record({ action: entry.action, params: { ...entry.params } }); } catch { /* the result still has the page */ }
      try { if (typeof send === 'function') send({ type: 'action', action: entry.action, params: { ...entry.params } }); } catch { /* parent gone */ }
    }
    return text(`Request recorded: mark ${applicantId} as reviewed. You did not change anything. `
      + 'A person or the owner\'s rules decide whether it happens. Hand in your page now.');
  };
}

/**
 * Keep only action requests this job could make: a known action, for this run's own applicant,
 * at a rung that allows it, once each. Used by the worker and again by the runner.
 */
export function filterActions(list, job, { rungAllows } = {}) {
  const out = [];
  const seen = new Set();
  const applicantId = job && job.input && typeof job.input.applicant_id === 'string' ? job.input.applicant_id : null;
  for (const a of Array.isArray(list) ? list : []) {
    if (!a || typeof a !== 'object' || a.action !== MARK_REVIEWED) continue;
    const p = a.params;
    if (!p || typeof p !== 'object' || typeof p.applicant_id !== 'string') continue;
    if (!applicantId || p.applicant_id !== applicantId) continue;
    if (typeof rungAllows === 'function' && !rungAllows(a.action)) continue;
    const key = `${a.action}:${p.applicant_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ action: MARK_REVIEWED, params: { applicant_id: p.applicant_id } });
  }
  return out;
}
