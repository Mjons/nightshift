import { useEffect, useId, useRef, useState } from 'react';
import { api } from '../api.js';

// Make your own agent (Roster): a name, the kind of work it owns, a model and its instructions.
// It opens where agent settings open, as the same drawer. The kinds offered are the company's own;
// "Something else" takes the owner's words, and the server matches them quietly. No catalog is
// ever listed here. Escape closes it, and focus goes back to whatever opened it.

const OWN = '__own';

export default function NewAgent({ onClose, onCreated }) {
  const [form, setForm] = useState(null); // GET /api/agents/new
  const [loadError, setLoadError] = useState('');
  const [name, setName] = useState('');
  const [kind, setKind] = useState(''); // a type_key, OWN, or '' before a pick
  const [ownWords, setOwnWords] = useState('');
  const [model, setModel] = useState('');
  const [instructions, setInstructions] = useState('');
  const [dirty, setDirty] = useState(false); // the owner typed in the instructions
  const [suggested, setSuggested] = useState(''); // the last prefill text
  const [kindNote, setKindNote] = useState(''); // a prefill refusal, said under the kind
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const nameRef = useRef(null);
  const headRef = useRef(null);
  const openerRef = useRef(typeof document !== 'undefined' ? document.activeElement : null);
  const prefillSeq = useRef(0);
  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const lastWords = useRef('');
  const titleId = useId();
  const nameId = useId();
  const kindId = useId();
  const ownId = useId();
  const modelId = useId();
  const modelHint = useId();
  const textId = useId();
  const textHint = useId();

  useEffect(() => {
    let alive = true;
    api
      .newAgentForm()
      .then((d) => {
        if (!alive) return;
        setForm(d);
        setModel(d.default_model || d.models?.[0]?.id || '');
        if (!d.kinds?.length) setKind(OWN);
      })
      .catch((e) => alive && setLoadError(e.message));
    return () => {
      alive = false;
    };
  }, []);

  // Focus the first field once the form is there (the heading until then); give focus back on close.
  const ready = Boolean(form?.can_create);
  useEffect(() => {
    if (ready) nameRef.current?.focus();
    else headRef.current?.focus();
  }, [ready]);
  useEffect(() => {
    const opener = openerRef.current;
    return () => {
      if (opener && typeof opener.focus === 'function' && document.contains(opener)) opener.focus();
    };
  }, []);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Suggested instructions for the kind picked. They fill the box only while the owner has not
  // typed in it; otherwise a link offers them. Only the latest answer counts.
  async function prefill(fields) {
    const seq = ++prefillSeq.current;
    setKindNote('');
    try {
      const d = await api.newAgentPrefill(fields);
      if (seq !== prefillSeq.current) return;
      const text = typeof d.instructions === 'string' ? d.instructions : '';
      setSuggested(text);
      if (!dirtyRef.current && text) setInstructions(text);
    } catch (e) {
      if (seq !== prefillSeq.current) return;
      setSuggested('');
      setKindNote(e.message);
    }
  }

  function pickKind(value) {
    setKind(value);
    setKindNote('');
    if (value && value !== OWN) {
      lastWords.current = '';
      prefill({ type_key: value });
    } else {
      prefillSeq.current += 1; // drop an answer still on its way
      setSuggested('');
      if (value === OWN && ownWords.trim()) askWords();
    }
  }

  function askWords() {
    const words = ownWords.trim();
    if (!words || words === lastWords.current) return;
    lastWords.current = words;
    prefill({ kind: words });
  }

  async function create(e) {
    e.preventDefault();
    if (sending) return;
    setSending(true);
    setError('');
    const body = { name: name.trim(), model, instructions };
    if (kind === OWN) body.kind = ownWords.trim();
    else body.type_key = kind;
    try {
      const d = await api.createAgent(body);
      onCreated?.(d?.agent?.id || null);
    } catch (err) {
      setError(err.message);
      setSending(false);
    }
  }

  const limits = form?.limits || {};
  const nameMax = limits.name_max || 24;
  const kindMax = limits.kind_max || 60;
  const textMax = limits.instructions_max || 4000;
  const kindChosen = kind === OWN ? Boolean(ownWords.trim()) : Boolean(kind);
  const canSend = Boolean(name.trim()) && kindChosen && Boolean(model) && Boolean(instructions.trim()) && !sending;
  const offerSuggested = dirty && suggested && suggested !== instructions;

  return (
    <aside className="drawer agent-drawer" aria-labelledby={titleId}>
      <header className="drawer-head">
        <div className="as-head">
          <span className="mono as-kicker">Roster</span>
          <h2 className="drawer-title" id={titleId} ref={headRef} tabIndex={-1}>New agent</h2>
        </div>
        <button type="button" className="btn-link mono" onClick={onClose}>Close</button>
      </header>
      <div className="as-body">
        {loadError && <p className="form-error" role="alert">{loadError}</p>}
        {!form && !loadError && <p className="muted">Loading</p>}
        {form && !form.can_create && <p className="as-text na-reason">{form.reason || 'You cannot make another agent right now.'}</p>}
        {ready && (
          <form className="na-form" onSubmit={create} noValidate>
            <section className="as-section">
              <label className="field-label mono" htmlFor={nameId}>Name</label>
              <input
                id={nameId}
                ref={nameRef}
                className="input as-input"
                value={name}
                maxLength={nameMax}
                autoComplete="off"
                placeholder="For example: Pip"
                onChange={(e) => setName(e.target.value)}
              />
              <div className={`field-hint ${name.length > nameMax - 4 ? 'is-warn' : ''}`}>{name.length} / {nameMax}</div>
            </section>

            <section className="as-section">
              <label className="field-label mono" htmlFor={kindId}>What work it owns</label>
              <select
                id={kindId}
                className="input as-select"
                value={kind}
                aria-describedby={kindNote ? `${kindId}-note` : undefined}
                onChange={(e) => pickKind(e.target.value)}
              >
                {form.kinds?.length > 0 && <option value="" disabled>Pick one</option>}
                {(form.kinds || []).map((k) => (
                  <option key={k.type_key} value={k.type_key}>{k.type_label}</option>
                ))}
                <option value={OWN}>Something else</option>
              </select>
              {kind === OWN && (
                <>
                  <label className="field-label mono na-own-label" htmlFor={ownId}>Say it in your own words</label>
                  <input
                    id={ownId}
                    className="input as-input"
                    value={ownWords}
                    maxLength={kindMax}
                    autoComplete="off"
                    placeholder="For example: social posts"
                    onChange={(e) => setOwnWords(e.target.value)}
                    onBlur={askWords}
                  />
                </>
              )}
              {kindNote && <p className="form-error na-kind-note" id={`${kindId}-note`} role="alert">{kindNote}</p>}
              <p className="as-sub">It takes every hand-off of this kind from now on.</p>
            </section>

            <section className="as-section">
              <label className="field-label mono" htmlFor={modelId}>Model</label>
              <select id={modelId} className="input as-select" value={model} aria-describedby={modelHint} onChange={(e) => setModel(e.target.value)}>
                {(form.models || []).map((m) => (
                  <option key={m.id} value={m.id}>{m.label}</option>
                ))}
              </select>
              <p className="as-sub" id={modelHint}>Opus costs the most, Haiku the least. You can change it later in its settings.</p>
            </section>

            <section className="as-section">
              <label className="field-label mono" htmlFor={textId}>Instructions</label>
              <textarea
                id={textId}
                className="input as-input na-text"
                rows={10}
                value={instructions}
                maxLength={textMax}
                aria-describedby={textHint}
                placeholder={kindChosen ? '' : 'Pick the work it owns and suggested instructions show up here.'}
                onChange={(e) => {
                  setInstructions(e.target.value);
                  setDirty(e.target.value.trim() !== '');
                }}
              />
              <div className="na-text-foot">
                <span className={`field-hint ${instructions.length > textMax - 100 ? 'is-warn' : ''}`}>{instructions.length} / {textMax}</span>
                {offerSuggested && (
                  <button
                    type="button"
                    className="btn-link mono na-suggest"
                    onClick={() => {
                      setInstructions(suggested);
                      setDirty(false);
                    }}
                  >
                    Use the suggested text
                  </button>
                )}
              </div>
              <p className="as-sub" id={textHint}>
                It starts at Shadow: it reads and drafts, and every draft waits for you in Needs You. Your red lines always win over these instructions, and they never give it a tool it does not have.
              </p>
            </section>

            {error && <p className="form-error" role="alert">{error}</p>}
            <div className="as-actions na-actions">
              <button type="submit" className="btn btn-primary btn-small" disabled={!canSend}>
                {sending ? 'Creating' : 'Create agent'}
              </button>
              <button type="button" className="btn-link mono" onClick={onClose}>Cancel</button>
            </div>
          </form>
        )}
      </div>
    </aside>
  );
}
