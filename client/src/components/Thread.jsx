import { useEffect, useRef } from 'react';
import { Moon, PersonDot } from './Node.jsx';
import { timeLabel } from './Inbox.jsx';

// Full conversation with Chief. Lives behind a toggle so day one stays quiet.
export default function Thread({ messages, onClose, onOpenBrief }) {
  const endRef = useRef(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages.length]);

  return (
    <aside className="drawer" aria-label="Conversation with Chief">
      <header className="drawer-head">
        <h2 className="drawer-title">Conversation</h2>
        <button type="button" className="btn-link mono" onClick={onClose}>Close</button>
      </header>
      <ol className="thread-list">
        {messages.map((m) => {
          const mine = m.author_type === 'member';
          return (
            <li key={m.id} className={`msg ${mine ? 'is-mine' : 'is-chief'}`}>
              <div className="msg-meta mono">
                {mine ? <PersonDot size={10} /> : m.author_type === 'agent' ? <Moon size={12} /> : null}
                <span>{m.author_name || (mine ? 'You' : 'Chief')}</span>
                <span className="msg-time">{timeLabel(m.created_at)}</span>
              </div>
              {m.body && <p className="msg-body">{m.body}</p>}
              {m.kind === 'brief_card' && m.meta?.brief_id && (
                <button type="button" className="chip" onClick={() => onOpenBrief(m.meta.brief_id)}>
                  <span className="mono chip-kicker">Brief</span> Open
                </button>
              )}
            </li>
          );
        })}
      </ol>
      <div ref={endRef} />
    </aside>
  );
}
