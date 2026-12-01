import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { timeLabel } from './Inbox.jsx';

// Short plain phrases for event kinds. Unknown kinds fall back to the raw kind string.
export const EVENT_LABEL = {
  'owner.created': 'Owner set up',
  'session.login': 'Signed in',
  'session.logout': 'Signed out',
  'chief.named': 'Chief named',
  'chief.asked': 'Chief asked',
  'owner.answered': 'Answered Chief',
  'message.posted': 'Message',
  'module.state_changed': 'Module changed',
  'module.requested': 'Asked for a module',
  'brief.drafted': 'Brief drafted',
  'brief.edited': 'Brief edited',
  'brief.confirmed': 'Brief confirmed',
  'brief.completed': 'Brief done',
  'task.created': 'Task created',
  'task.handed_off': 'Task handed off',
  'task.started': 'Task started',
  'task.finished': 'Task finished',
  'task.failed': 'Task failed',
  'task.blocked_on_access': 'Blocked on access',
  'agent.run.started': 'Run started',
  'agent.run.finished': 'Run finished',
  'agent.run.failed': 'Run failed',
  'agent.created': 'Specialist created',
  'agent.renamed': 'Agent renamed',
  'agent.updated': 'Agent model changed',
  'agent.instructions_changed': 'Agent instructions changed',
  'agent.rule_added': 'Standing rule added',
  'agent.rule_removed': 'Standing rule removed',
  'agent.lesson_removed': 'Lesson removed',
  'tool.called': 'Tool used',
  'tool.denied': 'Tool refused',
  'draft.delivered': 'Draft delivered',
  'draft.exported': 'Draft saved to folder',
  'draft.copied': 'Draft copied',
  'draft.gmail_drafted': 'Draft put in Gmail drafts',
  'draft.drive_saved': 'Draft saved to Drive',
  'connection.connected': 'Google connected',
  'connection.disconnected': 'Google disconnected',
  'connection.needs_reconnect': 'Google needs a reconnect',
  'connection.failed': 'Google sign-in did not finish',
  'result.approved_untouched': 'Approved as is',
  'result.approved_edited': 'Approved with edits',
  'result.sent_back': 'Sent back',
  'result.shipped': 'Shipped without review',
  'result.sampled': 'Sampled for a check',
  'needs_you.opened': 'Needs You item',
  'needs_you.resolved': 'Needs You resolved',
  'spend.cap_hit': 'Spend cap reached',
  'spend.cap_raised': 'Spend cap raised',
  'day.started': 'New day',
  'offer.made': 'Chief made an offer',
  'offer.answered': 'Offer answered',
  'loadmap.item_added': 'Load Map item added',
  'loadmap.item_moved': 'Load Map item moved',
  'loadmap.item_dropped': 'Load Map item dropped',
  'loadmap.item_handed_off': 'Load Map item handed off',
  'trust.promoted': 'Promoted',
  'trust.demoted': 'Moved down a rung',
  'action.requested': 'Action requested',
  'action.approved': 'Action approved',
  'action.declined': 'Action declined',
  'action.executed': 'Action done',
  'action.failed': 'Action failed',
  'grant.created': 'Access granted',
  'grant.expired': 'Access expired',
  'grant.revoked': 'Access revoked',
  'sample.fed': 'New applicants arrived',
  'boss.started': 'Offline afternoon started',
  'boss.ended': 'Offline afternoon ended',
  'company.set_up': 'Company set up',
  'company.updated': 'Company settings changed',
};

const RUNG = { shadow: 'Shadow', copilot: 'Co-pilot', solo: 'Solo', silent: 'Silent' };
const MODEL_LABEL = { 'claude-opus-5-5': 'Opus 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-haiku-5-5': 'Haiku 5.5' };

// A few kinds read better with one detail added.
function eventText(e) {
  const base = EVENT_LABEL[e.kind] || e.kind;
  const d = e.details || {};
  if (e.kind === 'trust.demoted' && d.to && d.reason === 'owner') return `${base} to ${RUNG[d.to] || d.to}, by you`;
  if ((e.kind === 'trust.promoted' || e.kind === 'trust.demoted') && d.to) return `${base} to ${RUNG[d.to] || d.to}`;
  if (e.kind === 'agent.updated' && d.model?.to) return `${base}: ${MODEL_LABEL[d.model.to] || d.model.to}`;
  if (e.kind === 'offer.answered' && d.answer) return `Offer ${d.answer}`;
  if (e.kind === 'module.state_changed' && d.module && d.to) return `${d.module.replace(/_/g, ' ')} ${d.to}`;
  if (e.kind === 'boss.ended' && d.state) return `${base}, ${String(d.state).replace(/_/g, ' ')}`;
  if (e.kind === 'agent.created' && d.name) return `${base}: ${d.name}`;
  if (e.kind === 'agent.renamed' && d.to) return `${base}: ${d.to}`;
  if (e.kind === 'connection.connected' && d.account_email) return `${base}: ${d.account_email}`;
  if (e.kind === 'company.updated' && Array.isArray(d.fields) && d.fields.length) {
    return `${base}: ${d.fields.map((f) => f.replace(/_/g, ' ').replace('workspace dir', 'folder')).join(', ')}`;
  }
  return base;
}

// A plain log of what happened. Refetches whenever `version` changes (driven by the live stream).
export default function Activity({ version, onClose }) {
  const [events, setEvents] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    api
      .events(100)
      .then((d) => alive && (setEvents(d.events || []), setError('')))
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [version]);

  return (
    <aside className="drawer" aria-label="Activity">
      <header className="drawer-head">
        <h2 className="drawer-title">Activity</h2>
        <button type="button" className="btn-link mono" onClick={onClose}>Close</button>
      </header>
      {error && <p className="form-error">{error}</p>}
      {!events && !error && <p className="muted">Loading</p>}
      {events && (
        <ol className="event-list">
          {events.map((e) => (
            <li key={e.id} className={`event actor-${e.actor_type}`}>
              <span className="event-kind" title={e.kind}>{eventText(e)}</span>
              <span className="event-actor">{e.actor_name || e.actor_type}</span>
              <span className="event-time mono">{timeLabel(e.ts)}</span>
              <span className="event-cost mono">{e.cost_usd != null && Number(e.cost_usd) > 0 ? `$${Number(e.cost_usd).toFixed(3)}` : ''}</span>
            </li>
          ))}
        </ol>
      )}
    </aside>
  );
}
