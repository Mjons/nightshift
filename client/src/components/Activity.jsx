import { useEffect, useState } from 'react';
import { api } from '../api.js';
import { timeLabel } from './Inbox.jsx';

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
              <span className="event-kind mono">{e.kind}</span>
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
