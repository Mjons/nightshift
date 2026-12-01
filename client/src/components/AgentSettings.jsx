import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../api.js';
import { RungPips, RUNGS, RUNG_LABEL } from './Agents.jsx';

// Agent settings (Phase 1.6), opened by clicking Chief or an agent's row where they already are.
// A drawer like Activity and Drafts. The basics are always there; rules, lessons and rungs show
// only once they have something in them. Everything an agent or a note wrote is plain text.
// Escape closes it (unless an editor inside it takes the Escape first), and focus goes back to
// whatever opened it.

const money = (n) => (Number.isFinite(Number(n)) ? `$${Number(n).toFixed(2)}` : '');

export default function AgentSettings({ agentId, version, onClose, onChanged }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const headRef = useRef(null);
  const openerRef = useRef(typeof document !== 'undefined' ? document.activeElement : null);
  const titleId = useId();

  useEffect(() => {
    let alive = true;
    api
      .agentSettings(agentId)
      .then((d) => alive && (setData(d), setError('')))
      .catch((e) => alive && setError(e.message));
    return () => {
      alive = false;
    };
  }, [agentId, version]);

  // Focus the heading when it opens; give focus back to the opener when it closes.
  useEffect(() => {
    const opener = openerRef.current;
    headRef.current?.focus();
    return () => {
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus();
    };
  }, []);

  // Escape closes the drawer. An editor inside it that is open takes the Escape first.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // One write at a time. The server answers with the fresh view.
  async function run(fn, done) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const d = await fn();
      setData(d);
      if (done) setNotice(done);
      onChanged?.();
      return true;
    } catch (e) {
      setError(e.message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  const a = data?.agent;
  const isChief = a?.kind === 'chief';
  return (
    <aside className="drawer agent-drawer" aria-labelledby={titleId}>
      <header className="drawer-head">
        <div className="as-head">
          <span className={`mono as-kicker ${isChief ? 'is-chief' : ''}`}>{isChief ? 'Chief' : a?.role === 'specialist' ? 'Specialist' : 'Agent'}</span>
          <h2 className="drawer-title" id={titleId} ref={headRef} tabIndex={-1}>
            {a ? a.name || 'Unnamed' : 'Agent settings'}
          </h2>
        </div>
        <button type="button" className="btn-link mono" onClick={onClose}>Close</button>
      </header>
      <div className="as-body">
        {error && <p className="form-error" role="alert">{error}</p>}
        {notice && !error && <p className="as-notice" role="status">{notice}</p>}
        {!a && !error && <p className="muted">Loading</p>}
        {a && (
          <>
            <NameField agent={a} max={data.limits?.name_max || 24} busy={busy}
              onSave={(name) => run(() => api.patchAgent(a.id, { name }), 'Renamed.')} />
            <ModelField agent={a} models={data.models || []} busy={busy}
              onSave={(model) => run(() => api.patchAgent(a.id, { model }), 'Model changed. It applies from the next run.')} />

            <section className="as-section" aria-label="What it does">
              <h3 className="field-label mono">What it does</h3>
              <p className="as-text">{a.does}</p>
              {a.work?.length > 0 && (
                <p className="as-sub">Kinds of work: {a.work.map((w) => w.type_label).join(', ')}</p>
              )}
            </section>

            {a.instructions?.editable && (
              <Instructions agent={a} busy={busy}
                onSave={(text) => run(() => api.patchAgent(a.id, { instructions: text }), 'Instructions saved. They apply from its next run.')}
                onReset={() => run(() => api.patchAgent(a.id, { instructions: null }), 'Back to the standard instructions. They apply from its next run.')} />
            )}

            <section className="as-section" aria-label="Tools right now">
              <h3 className="field-label mono">Tools right now</h3>
              {a.tools.map((t) => (
                <div key={t.type_key || 'chief'} className="as-tools">
                  {a.tools.length > 1 && t.type_label && <p className="as-sub">{t.type_label}</p>}
                  <ul className="as-list">
                    {t.lines.map((l) => <li key={l}>{l}</li>)}
                  </ul>
                </div>
              ))}
            </section>

            <section className="as-section" aria-label="Spend today">
              <h3 className="field-label mono">Spend today</h3>
              <p className="as-text mono as-spend">
                {money(a.spend.today_usd)}{a.spend.cap_usd != null ? ` of ${money(a.spend.cap_usd)}` : ''}
              </p>
              <p className="as-sub">Its daily cap is set in Nightshift's config. When it is reached, work pauses and Needs You asks.</p>
            </section>

            <section className="red-lines as-redlines" aria-label="Company red lines">
              <span className="field-label mono">Company red lines</span>
              <ul>
                {a.red_lines.map((l, i) => <li key={i}>{l}</li>)}
              </ul>
              <p className="as-sub">{a.red_lines_where}</p>
            </section>

            <Rules agent={a} limits={data.limits || {}} busy={busy}
              onAdd={(text, typeKey) => run(() => api.addAgentRule(a.id, text, typeKey), 'Rule added. It reaches the next run.')}
              onRemove={(rule) => run(() => api.removeAgentRule(a.id, rule.id), 'Rule removed.')} />

            {a.lessons.length > 0 && (
              <section className="as-section" aria-label="Lessons">
                <h3 className="field-label mono">Lessons</h3>
                <p className="as-sub">From your send-backs and edits. It reads them on every run. Remove one that is wrong.</p>
                <ul className="as-items">
                  {a.lessons.map((l) => (
                    <li key={`${l.index}-${l.text}`} className="as-item">
                      <span className="as-item-text">{l.text}</span>
                      <button type="button" className="btn-link mono as-remove" disabled={busy}
                        aria-label={`Remove lesson: ${l.text}`}
                        onClick={() => run(() => api.removeAgentLesson(a.id, l.index, l.text), 'Lesson removed.')}>
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {Array.isArray(a.rungs) && a.rungs.length > 0 && (
              <Rungs agent={a} busy={busy}
                onDemote={(r) => run(() => api.demoteAgent(a.id, r.type_key), 'Moved down a rung.')} />
            )}

            <details className="as-section as-playbook">
              <summary className="mono">Playbook: {a.playbook.title.toLowerCase()}</summary>
              <div className="as-playbook-text">{a.playbook.text || 'Not available.'}</div>
            </details>
          </>
        )}
      </div>
    </aside>
  );
}

function NameField({ agent, max, busy, onSave }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const inputRef = useRef(null);
  const id = useId();

  function start() {
    setName(agent.name || '');
    setEditing(true);
    requestAnimationFrame(() => inputRef.current?.select());
  }
  async function save(e) {
    e.preventDefault();
    if (await onSave(name.trim())) setEditing(false);
  }

  if (!editing) {
    return (
      <section className="as-section as-row" aria-label="Name">
        <div>
          <span className="field-label mono">Name</span>
          <span className="as-text">{agent.name || 'Unnamed'}</span>
        </div>
        {agent.name && (
          <button type="button" className="btn-link mono" onClick={start} disabled={busy}>Rename</button>
        )}
      </section>
    );
  }
  return (
    <form className="as-section" onSubmit={save}>
      <label className="field-label mono" htmlFor={id}>Name</label>
      <input
        id={id}
        ref={inputRef}
        className="input as-input"
        value={name}
        maxLength={max}
        autoComplete="off"
        autoFocus
        onChange={(e) => setName(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            setEditing(false);
          }
        }}
      />
      <div className="as-actions">
        <button type="submit" className="btn btn-secondary btn-small" disabled={busy || !name.trim()}>Save name</button>
        <button type="button" className="btn-link mono" onClick={() => setEditing(false)}>Cancel</button>
      </div>
    </form>
  );
}

function ModelField({ agent, models, busy, onSave }) {
  const id = useId();
  const hint = useId();
  const known = models.some((m) => m.id === agent.model);
  return (
    <section className="as-section" aria-label="Model">
      <label className="field-label mono" htmlFor={id}>Model</label>
      <select
        id={id}
        className="input as-select"
        value={agent.model}
        disabled={busy}
        aria-describedby={hint}
        onChange={(e) => e.target.value !== agent.model && onSave(e.target.value)}
      >
        {!known && <option value={agent.model} disabled>{agent.model} (not on the list)</option>}
        {models.map((m) => (
          <option key={m.id} value={m.id}>{m.label}</option>
        ))}
      </select>
      <p className="as-sub" id={hint}>Opus costs the most, Haiku the least. A change applies from its next run.</p>
    </section>
  );
}

// Its own instructions, for an agent you can give them to. Your own text, or the standard
// instructions for its kind of work. Shown as plain text; editing opens a box with a counter.
function Instructions({ agent, busy, onSave, onReset }) {
  const ins = agent.instructions;
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  const [confirm, setConfirm] = useState(false);
  const boxRef = useRef(null);
  const id = useId();
  const max = ins.max || 4000;

  function start() {
    setText(ins.text || '');
    setConfirm(false);
    setEditing(true);
    // The caret goes to the end, where an addition usually goes.
    requestAnimationFrame(() => {
      const box = boxRef.current;
      if (!box) return;
      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    });
  }
  async function save(e) {
    e.preventDefault();
    if (await onSave(text)) setEditing(false);
  }

  return (
    <section className="as-section" aria-label="Instructions">
      <div className="as-instr-head">
        {editing ? (
          <label className="field-label mono" htmlFor={id}>Instructions</label>
        ) : (
          <h3 className="field-label mono">Instructions</h3>
        )}
        {ins.version > 0 && <span className="as-item-meta mono as-instr-version">Version {ins.version}</span>}
      </div>
      {editing ? (
        <form className="as-rule-form" onSubmit={save}>
          <textarea
            id={id}
            ref={boxRef}
            className="input as-input as-instr-input"
            rows={10}
            value={text}
            maxLength={max}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setEditing(false);
              }
            }}
          />
          <div className={`field-hint ${text.length > max - 100 ? 'is-warn' : ''}`}>{text.length} / {max}</div>
          <p className="as-sub">Your red lines always win over these instructions, and they never give it a tool it does not have.</p>
          <div className="as-actions">
            <button type="submit" className="btn btn-secondary btn-small" disabled={busy || !text.trim()}>Save instructions</button>
            <button type="button" className="btn-link mono" onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </form>
      ) : (
        <>
          {ins.custom ? (
            <div className="as-playbook-text as-instr-text">{ins.text}</div>
          ) : (
            <p className="as-sub">It uses the standard instructions for its kind of work.</p>
          )}
          {!confirm && (
            <div className="as-actions">
              <button type="button" className="btn-link mono as-add" onClick={start} disabled={busy}>Edit</button>
              {ins.custom && (
                <button type="button" className="btn-link mono as-add" onClick={() => setConfirm(true)} disabled={busy}>
                  Use the standard instructions
                </button>
              )}
            </div>
          )}
          {confirm && (
            <div className="as-confirm" role="group" aria-label="Confirm going back to the standard instructions">
              <p className="as-sub">
                Go back to the standard instructions for its kind of work? Your own text stops being used from its next run.
              </p>
              <div className="as-actions">
                <button type="button" className="btn btn-secondary btn-small" disabled={busy}
                  onClick={async () => { if (await onReset()) setConfirm(false); }}>
                  Use the standard instructions
                </button>
                <button type="button" className="btn-link mono" onClick={() => setConfirm(false)}>Cancel</button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

// Your rules: shown once one exists. Until then only a quiet "Add a rule" link.
function Rules({ agent, limits, busy, onAdd, onRemove }) {
  const [adding, setAdding] = useState(false);
  const [text, setText] = useState('');
  const [kind, setKind] = useState('');
  const textId = useId();
  const kindId = useId();
  const max = limits.rule_max || 300;
  const rules = agent.rules || [];
  const kinds = agent.kind === 'chief' ? [] : agent.work || [];

  function start() {
    setText('');
    setKind(kinds.length === 1 ? kinds[0].type_key : '');
    setAdding(true);
  }
  async function save(e) {
    e.preventDefault();
    if (await onAdd(text.trim(), kind || null)) setAdding(false);
  }

  const form = adding && (
    <form className="as-rule-form" onSubmit={save}>
      <label className="field-label mono" htmlFor={textId}>New rule</label>
      <textarea
        id={textId}
        className="input as-input"
        rows={2}
        value={text}
        maxLength={max}
        placeholder={agent.kind === 'chief' ? 'For example: keep answers to two sentences.' : 'For example: sign off as Coach Mike.'}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            setAdding(false);
          }
        }}
        autoFocus
      />
      <div className={`field-hint ${text.length > max - 20 ? 'is-warn' : ''}`}>{text.length} / {max}</div>
      {kinds.length > 0 && (
        <>
          <label className="field-label mono" htmlFor={kindId}>For</label>
          <select id={kindId} className="input as-select" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">All its work</option>
            {kinds.map((k) => (
              <option key={k.type_key} value={k.type_key}>{k.type_label}</option>
            ))}
          </select>
        </>
      )}
      <p className="as-sub">It reaches every later run{kind ? ' of that kind of work' : ''}. Red lines and the permission checks still win.</p>
      <div className="as-actions">
        <button type="submit" className="btn btn-secondary btn-small" disabled={busy || !text.trim()}>Save rule</button>
        <button type="button" className="btn-link mono" onClick={() => setAdding(false)}>Cancel</button>
      </div>
    </form>
  );

  if (!rules.length) {
    return (
      <section className="as-section" aria-label="Your rules">
        {form || <button type="button" className="btn-link mono as-add" onClick={start} disabled={busy}>Add a rule</button>}
      </section>
    );
  }
  return (
    <section className="as-section" aria-label="Your rules">
      <h3 className="field-label mono">Your rules</h3>
      <p className="as-sub">It follows these on every run they cover. Red lines and the permission checks still win.</p>
      <ul className="as-items">
        {rules.map((r) => (
          <li key={r.id} className="as-item">
            <span className="as-item-text">{r.text}</span>
            <span className="as-item-meta mono">
              {r.type_label || 'All its work'}{r.source === 'send_back' ? ', from a send-back' : ''}
            </span>
            <button type="button" className="btn-link mono as-remove" disabled={busy}
              aria-label={`Remove rule: ${r.text}`} onClick={() => onRemove(r)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      {form || <button type="button" className="btn-link mono as-add" onClick={start} disabled={busy}>Add a rule</button>}
    </section>
  );
}

// Rungs, once the Trust Ladder is open: one line per kind of work. Only ever down from here.
function Rungs({ agent, busy, onDemote }) {
  const [confirm, setConfirm] = useState(null); // type_key being confirmed
  return (
    <section className="as-section" aria-label="Rungs">
      <h3 className="field-label mono">Rungs</h3>
      <ul className="as-items">
        {agent.rungs.map((r) => {
          const below = RUNGS[RUNGS.indexOf(r.rung) - 1];
          return (
            <li key={r.type_key} className="as-rung">
              <div className="as-rung-head">
                <span className="as-item-text">{r.type_label}</span>
                <RungPips rung={r.rung} />
                <span className="rung-label mono">{RUNG_LABEL[r.rung] || r.rung}</span>
              </div>
              {r.streak > 0 && <p className="rung-streak">{r.streak} in a row untouched</p>}
              {r.next ? (
                <p className="as-sub">Next: {r.next.label}. {r.next.allows} {r.next.earned}</p>
              ) : (
                <p className="as-sub">Top rung.</p>
              )}
              {r.can_move_down && below && confirm !== r.type_key && (
                <button type="button" className="btn-link mono as-down" disabled={busy} onClick={() => setConfirm(r.type_key)}>
                  Move down a rung
                </button>
              )}
              {confirm === r.type_key && below && (
                <div className="as-confirm" role="group" aria-label="Confirm moving down">
                  <p className="as-sub">
                    Move {agent.name} down to {RUNG_LABEL[below]} on {String(r.type_label).toLowerCase()}? It takes effect from its next run. Moving back up is earned.
                  </p>
                  <div className="as-actions">
                    <button type="button" className="btn btn-secondary btn-small" disabled={busy}
                      onClick={async () => { await onDemote(r); setConfirm(null); }}>
                      Move down
                    </button>
                    <button type="button" className="btn-link mono" onClick={() => setConfirm(null)}>Cancel</button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
