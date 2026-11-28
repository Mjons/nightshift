import { useState } from 'react';
import { AgentSquare } from './Node.jsx';

export const KIND_LABEL = {
  draft_review: 'Draft page',
  spend_cap: 'Spend cap',
  agent_error: 'Problem',
  approval: 'Approval',
  action_approval: 'Approval',
};

// Applicant pages say "Draft page"; general drafts just "Draft".
export function kindLabel(item) {
  if (item.kind === 'draft_review') {
    const t = item.title || '';
    return /^Draft page/i.test(t) || !/^Draft/i.test(t) ? 'Draft page' : 'Draft';
  }
  return KIND_LABEL[item.kind] || item.kind;
}

export const RESOLUTION_LABEL = {
  approve: 'Approved',
  approved_untouched: 'Approved',
  approve_edited: 'Approved with edits',
  approved_edited: 'Approved with edits',
  send_back: 'Sent back',
  sent_back: 'Sent back',
  raise_cap: 'Cap raised',
  wait: 'Waited',
  retry: 'Retried',
  dismiss: 'Dismissed',
  dismissed: 'Dismissed',
};

export function timeLabel(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export default function Inbox({ items, stage, tasks, onOpen, onShowBrief, actionsBlocked = 0 }) {
  const open = items.filter((i) => i.state === 'open');
  const allResolved = items.filter((i) => i.state !== 'open');
  const [showAll, setShowAll] = useState(false);
  const DONE_SHOWN = 3;
  const resolved = showAll ? allResolved : allResolved.slice(0, DONE_SHOWN);

  return (
    <section className="card inbox" aria-labelledby="inbox-title">
      <header className="inbox-head">
        <h2 id="inbox-title" className="card-title">Needs You</h2>
        <span className={`count-pill mono ${open.length ? 'is-on' : ''}`} aria-label={`${open.length} open`}>
          {open.length}
        </span>
        {onShowBrief && (
          <button type="button" className="btn-link mono inbox-brief" onClick={onShowBrief}>Back to brief</button>
        )}
      </header>

      {open.length === 0 && (
        <p className="empty">
          {stage === 'working' || (tasks && tasks.queued + tasks.running > 0)
            ? 'Drafts land here as they finish.'
            : 'Nothing needs you right now.'}
        </p>
      )}

      {actionsBlocked > 0 && (
        <p className="inbox-blocked">
          {actionsBlocked === 1 ? '1 approved action is' : `${actionsBlocked} approved actions are`} waiting for access.
        </p>
      )}

      {open.length > 0 && (
        <ul className="inbox-list">
          {open.map((item) => {
            const nActions = Array.isArray(item.body?.actions) ? item.body.actions.length : 0;
            return (
              <li key={item.id}>
                <button type="button" className={`inbox-item kind-${item.kind}`} onClick={() => onOpen(item.id)}>
                  <span className="inbox-kind mono">
                    {item.kind === 'draft_review' && <AgentSquare size={9} />}
                    {kindLabel(item)}
                    {item.body?.agent_name ? <span className="inbox-agent">{item.body.agent_name}</span> : null}
                  </span>
                  <span className="inbox-name">
                    {item.subject_label || item.title}
                    {item.body?.sampled ? <span className="sampled-tag mono">Sampled</span> : null}
                  </span>
                  {item.subject_label && item.title && !item.title.includes(item.subject_label) && !/^Draft( page)?( ready)?$/i.test(item.title) && (
                    <span className="inbox-title">{item.title}</span>
                  )}
                  {item.kind === 'spend_cap' && item.body?.scope === 'total' && (
                    <span className="inbox-title">All your companies together</span>
                  )}
                  {nActions > 0 && (
                    <span className="inbox-title inbox-asks">Asks to act: {nActions === 1 ? '1 action' : `${nActions} actions`} waiting on you</span>
                  )}
                  <span className="inbox-time mono">{timeLabel(item.created_at)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {resolved.length > 0 && (
        <>
          <div className="inbox-sep mono">Done</div>
          <ul className="inbox-list is-resolved">
            {resolved.map((item) => (
              <li key={item.id}>
                <button type="button" className={`inbox-item kind-${item.kind} is-resolved res-${item.resolution}`} onClick={() => onOpen(item.id)}>
                  <span className="inbox-kind mono">{kindLabel(item)}</span>
                  <span className="inbox-name">{item.subject_label || item.title}</span>
                  <span className={`inbox-res mono res-${item.resolution}`}>
                    {RESOLUTION_LABEL[item.resolution] || item.resolution || 'Resolved'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
          {allResolved.length > DONE_SHOWN && (
            <button type="button" className="btn-link mono inbox-more" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
              {showAll ? 'Show fewer' : `Show all ${allResolved.length}`}
            </button>
          )}
        </>
      )}
    </section>
  );
}
