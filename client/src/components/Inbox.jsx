import { AgentSquare } from './Node.jsx';

export const KIND_LABEL = {
  draft_review: 'Draft page',
  spend_cap: 'Spend cap',
  agent_error: 'Problem',
};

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

export default function Inbox({ items, stage, tasks, onOpen, onShowBrief }) {
  const open = items.filter((i) => i.state === 'open');
  const resolved = items.filter((i) => i.state !== 'open');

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

      {open.length > 0 && (
        <ul className="inbox-list">
          {open.map((item) => (
            <li key={item.id}>
              <button type="button" className={`inbox-item kind-${item.kind}`} onClick={() => onOpen(item.id)}>
                <span className="inbox-kind mono">
                  {item.kind === 'draft_review' && <AgentSquare size={9} />}
                  {KIND_LABEL[item.kind] || item.kind}
                </span>
                <span className="inbox-name">{item.subject_label || item.title}</span>
                {item.subject_label && item.title && item.title !== item.subject_label && (
                  <span className="inbox-title">{item.title}</span>
                )}
                <span className="inbox-time mono">{timeLabel(item.created_at)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {resolved.length > 0 && (
        <>
          <div className="inbox-sep mono">Done</div>
          <ul className="inbox-list is-resolved">
            {resolved.map((item) => (
              <li key={item.id}>
                <button type="button" className={`inbox-item kind-${item.kind} is-resolved res-${item.resolution}`} onClick={() => onOpen(item.id)}>
                  <span className="inbox-kind mono">{KIND_LABEL[item.kind] || item.kind}</span>
                  <span className="inbox-name">{item.subject_label || item.title}</span>
                  <span className={`inbox-res mono res-${item.resolution}`}>
                    {RESOLUTION_LABEL[item.resolution] || item.resolution || 'Resolved'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
