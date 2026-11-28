import { useState } from 'react';
import { api } from '../api.js';

const BUCKETS = [
  ['hand_off', 'Hand off'],
  ['undecided', 'Not sorted'],
  ['keep', 'Keep'],
];
const BUCKET_LABEL = Object.fromEntries(BUCKETS);
const HANDED_LABEL = { handed_off: 'Handed off', done: 'Done' };

export default function LoadMap({ loadMap, onChanged, onOpenBrief }) {
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState('');
  const [text, setText] = useState('');
  const [adding, setAdding] = useState(false);

  const items = (loadMap?.items || []).filter((i) => i.state !== 'dropped');
  const open = items.filter((i) => i.state === 'open');
  const handed = items.filter((i) => i.state === 'handed_off' || i.state === 'done');
  const c = loadMap?.counts || {};
  const onYou = loadMap?.items ? open.length : (c.keep || 0) + (c.hand_off || 0) + (c.undecided || 0);
  const off = loadMap?.items ? handed.length : c.handed_off || 0;
  const total = onYou + off;

  async function run(id, fn) {
    setBusyId(id);
    setError('');
    try {
      await fn();
      await onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  }

  async function add(e) {
    e.preventDefault();
    const title = text.trim();
    if (!title || adding) return;
    setAdding(true);
    setError('');
    try {
      await api.addLoadItem(title);
      setText('');
      await onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setAdding(false);
    }
  }

  return (
    <section className="card side-card loadmap" aria-labelledby="loadmap-title">
      <h2 id="loadmap-title" className="side-title mono">Load Map</h2>
      <div className="lm-counts">
        <span className="lm-num is-on-you">{onYou}</span>
        <span className="lm-unit">still on you</span>
        <span className="lm-num is-off">{off}</span>
        <span className="lm-unit">handed off</span>
      </div>
      <div className="lm-bar" aria-hidden="true">
        {total === 0 ? (
          <span className="lm-bar-empty" />
        ) : (
          <>
            {onYou > 0 && <span className="lm-bar-on" style={{ flexGrow: onYou }} />}
            {off > 0 && <span className="lm-bar-off" style={{ flexGrow: off }} />}
          </>
        )}
      </div>

      {total === 0 && <p className="muted lm-empty">Nothing mapped yet. Answer the daily question, or add something below.</p>}

      {BUCKETS.map(([bucket, label]) => {
        const list = open.filter((i) => i.bucket === bucket);
        if (!list.length) return null;
        return (
          <div className={`lm-group bucket-${bucket}`} key={bucket}>
            <h3 className="lm-group-title mono">
              {label} <span className="lm-group-n">{list.length}</span>
            </h3>
            <ul className="lm-list">
              {list.map((item) => (
                <li key={item.id} className="lm-item">
                  <div className="lm-item-title">{item.title}</div>
                  {(item.reason || item.detail) && <p className="lm-item-why">{item.reason || item.detail}</p>}
                  <div className="lm-item-actions">
                    {bucket === 'hand_off' && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-small lm-handoff"
                        disabled={busyId === item.id}
                        onClick={() => run(item.id, () => api.handOffLoadItem(item.id))}
                      >
                        Hand off
                      </button>
                    )}
                    <span className="lm-move">
                      <span className="lm-move-label mono" aria-hidden="true">Move to</span>
                      {BUCKETS.filter(([b]) => b !== bucket).map(([b, l]) => (
                        <button
                          key={b}
                          type="button"
                          className="btn-link mono lm-link"
                          disabled={busyId === item.id}
                          aria-label={`Move ${item.title} to ${l}`}
                          onClick={() => run(item.id, () => api.patchLoadItem(item.id, { bucket: b }))}
                        >
                          {l}
                        </button>
                      ))}
                      <button
                        type="button"
                        className="btn-link mono lm-link lm-drop"
                        disabled={busyId === item.id}
                        aria-label={`Drop ${item.title}`}
                        onClick={() => run(item.id, () => api.patchLoadItem(item.id, { state: 'dropped' }))}
                      >
                        Drop
                      </button>
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        );
      })}

      {handed.length > 0 && (
        <div className="lm-group is-handed">
          <h3 className="lm-group-title mono">
            Handed off <span className="lm-group-n">{handed.length}</span>
          </h3>
          <ul className="lm-list">
            {handed.map((item) => (
              <li key={item.id} className={`lm-item is-${item.state}`}>
                <div className="lm-item-row">
                  <span className="lm-item-title">{item.title}</span>
                  {item.brief_id && onOpenBrief ? (
                    <button type="button" className="btn-link mono lm-state" onClick={() => onOpenBrief(item.brief_id)} title="Open the brief">
                      {HANDED_LABEL[item.state]}
                    </button>
                  ) : (
                    <span className="mono lm-state">{HANDED_LABEL[item.state]}</span>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {error && <p className="form-error" role="alert">{error}</p>}

      <form className="lm-add" onSubmit={add}>
        <label className="field-label mono" htmlFor="lm-add-input">Add something</label>
        <div className="lm-add-row">
          <input
            id="lm-add-input"
            className="input"
            value={text}
            maxLength={200}
            placeholder="Something still on you"
            onChange={(e) => setText(e.target.value)}
            autoComplete="off"
          />
          <button type="submit" className="btn btn-secondary" disabled={adding || !text.trim()}>Add</button>
        </div>
      </form>
    </section>
  );
}

export { BUCKET_LABEL };
