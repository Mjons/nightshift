import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';

const FILTERS = [
  ['all', 'All'],
  ['waiting', 'Waiting'],
  ['approved', 'Approved'],
  ['sent_back', 'Sent back'],
];
const PAGE = 50;

function dayLabel(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

// The Drafts list (a module, shown only once unlocked): every draft the agents wrote, newest first,
// with a search over the title and three filters. Each row opens the draft page.
// Refetches when `version` changes (driven by the live stream).
export default function Drafts({ version, openId, onOpen, onClose }) {
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const [data, setData] = useState(null);
  const [shown, setShown] = useState(PAGE);
  const [error, setError] = useState('');
  const searchRef = useRef(null);

  // A short pause after typing, so each key press does not ask the server.
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 250);
    return () => clearTimeout(t);
  }, [q]);

  useEffect(() => {
    setShown(PAGE);
  }, [query, filter]);

  useEffect(() => {
    let alive = true;
    api
      .drafts({ q: query, filter, limit: Math.min(shown, 100), offset: 0 })
      .then(async (d) => {
        // More than one page shown: fetch the rest in steps of 100 (the server's cap).
        let rows = d.drafts || [];
        while (alive && rows.length < shown && rows.length < d.total) {
          const next = await api.drafts({ q: query, filter, limit: Math.min(100, shown - rows.length), offset: rows.length });
          if (!next.drafts?.length) break;
          rows = rows.concat(next.drafts);
        }
        if (alive) {
          setData({ ...d, drafts: rows });
          setError('');
        }
      })
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [version, query, filter, shown]);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  const counts = data?.counts || {};
  const rows = data?.drafts || [];

  return (
    <aside className="drawer drafts-drawer" aria-label="Drafts">
      <header className="drawer-head">
        <h2 className="drawer-title">Drafts</h2>
        <button type="button" className="btn-link mono" onClick={onClose}>Close</button>
      </header>
      <div className="drafts-tools">
        <label className="sr-only" htmlFor="drafts-search">Search drafts by title</label>
        <input
          id="drafts-search"
          ref={searchRef}
          className="input drafts-search"
          type="search"
          placeholder="Search titles"
          maxLength={100}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          autoComplete="off"
        />
        <div className="drafts-filters" role="group" aria-label="Show">
          {FILTERS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              className={`drafts-filter mono ${filter === key ? 'is-on' : ''}`}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {label}
              {counts[key] != null ? ` ${counts[key]}` : ''}
            </button>
          ))}
        </div>
      </div>
      {error && <p className="form-error drafts-tools">{error}</p>}
      {!data && !error && <p className="muted drafts-tools">Loading</p>}
      {data && (
        <div className="drafts-list">
          {rows.length === 0 && (
            <p className="drafts-empty">
              {query ? 'No draft title matches that.' : filter === 'all' ? 'No drafts yet.' : 'None here.'}
            </p>
          )}
          <ul className="inbox-list">
            {rows.map((d) => (
              <li key={d.id}>
                <button
                  type="button"
                  className={`drafts-row st-${d.status} ${openId === d.id ? 'is-open' : ''}`}
                  aria-current={openId === d.id ? 'true' : undefined}
                  onClick={() => onOpen(d.id)}
                >
                  <span className="drafts-name">{d.title}</span>
                  <span className="drafts-status mono">{d.status_label}</span>
                  <span className="drafts-meta">
                    {[d.subject_label && !d.title.includes(d.subject_label) ? d.subject_label : null, d.agent_name]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                  <span className="drafts-time mono">{dayLabel(d.created_at)}</span>
                </button>
              </li>
            ))}
          </ul>
          {rows.length < (data.total || 0) && (
            <button type="button" className="btn-link mono drafts-more" onClick={() => setShown((n) => n + PAGE)}>
              Show more ({data.total - rows.length} left)
            </button>
          )}
        </div>
      )}
    </aside>
  );
}
