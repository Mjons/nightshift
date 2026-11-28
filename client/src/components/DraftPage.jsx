import { useLayoutEffect, useRef, useState } from 'react';
import { AgentSquare } from './Node.jsx';
import { KIND_LABEL, RESOLUTION_LABEL, timeLabel } from './Inbox.jsx';

const RULE_LABEL = { revenue: 'Revenue', role: 'Role', track_record: 'Track record' };
const RULE_HINT = {
  revenue: 'Owns a business at $1M+ a year',
  role: 'VP or above at a $10M+ company',
  track_record: 'Built or scaled a business to that level before',
};
const STATUS_LABEL = { shown: 'Shown', not_shown: 'Not shown', unclear: 'Unclear' };
const RULE_ORDER = ['revenue', 'role', 'track_record'];

function Grow({ value, onChange, className = 'edit-input', ...rest }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  return <textarea ref={ref} rows={1} className={className} value={value} onChange={(e) => onChange(e.target.value)} {...rest} />;
}

function toLines(arr) {
  return (arr || []).join('\n');
}
function fromLines(s) {
  return s.split('\n').map((l) => l.trim()).filter(Boolean);
}

function normalize(page) {
  const byRule = Object.fromEntries((page?.rule_checks || []).map((r) => [r.rule, r]));
  return {
    applicant_id: page?.applicant_id || '',
    headline: page?.headline || '',
    summary: page?.summary || '',
    rule_checks: RULE_ORDER.map((rule) => ({
      rule,
      status: byRule[rule]?.status || 'unclear',
      evidence: byRule[rule]?.evidence || '',
      note: byRule[rule]?.note || '',
    })),
    unverified: page?.unverified || [],
    questions: page?.questions || [],
    web_checks: page?.web_checks || [],
    sources: page?.sources || [],
  };
}

// Detail view for one Needs You item. Draft pages get the full page; spend caps and errors get a short card.
export default function ItemDetail({ item, task, onBack, onResolve }) {
  if (!item) return null;
  if (item.kind === 'draft_review') return <DraftPage item={item} task={task} onBack={onBack} onResolve={onResolve} />;
  return <SmallItem item={item} task={task} onBack={onBack} onResolve={onResolve} />;
}

function BackBar({ onBack, item }) {
  return (
    <div className="detail-back">
      <button type="button" className="btn-link mono" onClick={onBack}>
        <span aria-hidden="true">&larr; </span>Needs You
      </button>
      <span className="mono detail-kind">{KIND_LABEL[item.kind] || item.kind}</span>
    </div>
  );
}

function SmallItem({ item, onBack, onResolve }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const open = item.state === 'open';
  const isCap = item.kind === 'spend_cap';
  const message = item.body?.message || '';

  async function act(action) {
    setBusy(true);
    setError('');
    try {
      await onResolve(item.id, { action });
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <section className={`card item-card kind-${item.kind}`} aria-labelledby="item-title">
      <BackBar onBack={onBack} item={item} />
      <h2 id="item-title" className="card-title">{item.title || (isCap ? "Today's cap is reached" : 'Something went wrong')}</h2>
      {item.subject_label && <p className="item-subject">{item.subject_label}</p>}
      {message && <p className="item-message">{message}</p>}
      {isCap && item.body?.today_usd != null && item.body?.cap_usd != null && (
        <p className="mono item-figures">
          ${Number(item.body.today_usd).toFixed(2)} / ${Number(item.body.cap_usd).toFixed(2)}
        </p>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      {open ? (
        <div className="card-actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act(isCap ? 'raise_cap' : 'retry')}>
            {isCap ? "Raise today's cap" : 'Try again'}
          </button>
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => act(isCap ? 'wait' : 'dismiss')}>
            {isCap ? 'Wait' : 'Dismiss'}
          </button>
        </div>
      ) : (
        <p className="resolved-line mono">
          {RESOLUTION_LABEL[item.resolution] || 'Resolved'} {timeLabel(item.resolved_at)}
        </p>
      )}
    </section>
  );
}

function DraftPage({ item, task, onBack, onResolve }) {
  const page = normalize(task?.result || item.body?.result || item.body?.page);
  const [mode, setMode] = useState('view'); // view | edit | send_back
  const [draft, setDraft] = useState(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const open = item.state === 'open';

  function startEdit() {
    setDraft({
      ...page,
      unverified: toLines(page.unverified),
      questions: toLines(page.questions),
      sources: toLines(page.sources),
      web_checks: page.web_checks.map((w) => ({ query: w.query || '', finding: w.finding || '' })),
    });
    setError('');
    setMode('edit');
  }

  async function act(payload) {
    setBusy(true);
    setError('');
    try {
      await onResolve(item.id, payload);
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  function saveEdited() {
    if (!draft.headline.trim() || !draft.summary.trim()) {
      setError('Headline and summary cannot be empty.');
      return;
    }
    const edited_result = {
      applicant_id: draft.applicant_id,
      headline: draft.headline.trim(),
      summary: draft.summary.trim(),
      rule_checks: draft.rule_checks.map((r) => ({
        rule: r.rule,
        status: r.status,
        evidence: r.evidence.trim(),
        note: r.note.trim(),
      })),
      unverified: fromLines(draft.unverified),
      questions: fromLines(draft.questions),
      web_checks: draft.web_checks
        .map((w) => ({ query: w.query.trim(), finding: w.finding.trim() }))
        .filter((w) => w.query || w.finding),
      sources: fromLines(draft.sources),
    };
    act({ action: 'approve_edited', edited_result });
  }

  function sendBack() {
    if (!note.trim()) {
      setError('Add a short note so the agent knows what to fix.');
      return;
    }
    act({ action: 'send_back', note: note.trim() });
  }

  const set = (k, v) => setDraft((d) => ({ ...d, [k]: v }));
  const setRule = (i, k, v) =>
    setDraft((d) => ({ ...d, rule_checks: d.rule_checks.map((r, j) => (j === i ? { ...r, [k]: v } : r)) }));
  const setWeb = (i, k, v) =>
    setDraft((d) => ({ ...d, web_checks: d.web_checks.map((w, j) => (j === i ? { ...w, [k]: v } : w)) }));

  const editing = mode === 'edit';
  const p = editing ? draft : page;

  return (
    <article className={`card draft-page ${editing ? 'is-editing' : ''}`} aria-labelledby="draft-name">
      <BackBar onBack={onBack} item={item} />

      <div className="draft-who">
        <h2 id="draft-name" className="draft-name">{item.subject_label || page.applicant_id}</h2>
        <span className="draft-by mono">
          <AgentSquare size={9} /> Drafted by {item.body?.agent_name || 'Applicant Reader'}
          {task?.simulated ? ' (simulated)' : ''}
        </span>
      </div>

      {editing ? (
        <>
          <label className="field-label mono" htmlFor="ed-headline">Headline</label>
          <Grow id="ed-headline" value={p.headline} onChange={(v) => set('headline', v)} className="edit-input edit-headline" />
          <label className="field-label mono" htmlFor="ed-summary">Summary</label>
          <Grow id="ed-summary" value={p.summary} onChange={(v) => set('summary', v)} />
        </>
      ) : (
        <>
          <p className="draft-headline">{p.headline}</p>
          <p className="draft-summary">{p.summary}</p>
        </>
      )}

      <section className="draft-section" aria-label="Entry rules">
        <h3 className="field-label mono">Entry rules</h3>
        <ul className="rule-list">
          {p.rule_checks.map((r, i) => (
            <li key={r.rule} className={`rule status-${r.status}`}>
              <div className="rule-top">
                <span className="rule-name">{RULE_LABEL[r.rule] || r.rule}</span>
                {editing ? (
                  <select
                    className="rule-select mono"
                    aria-label={`${RULE_LABEL[r.rule]} status`}
                    value={r.status}
                    onChange={(e) => setRule(i, 'status', e.target.value)}
                  >
                    <option value="shown">Shown</option>
                    <option value="not_shown">Not shown</option>
                    <option value="unclear">Unclear</option>
                  </select>
                ) : (
                  <span className={`status-pill mono status-${r.status}`}>{STATUS_LABEL[r.status] || r.status}</span>
                )}
              </div>
              <div className="rule-hint">{RULE_HINT[r.rule]}</div>
              {editing ? (
                <>
                  <Grow aria-label={`${RULE_LABEL[r.rule]} evidence`} placeholder="Evidence from the application" value={r.evidence} onChange={(v) => setRule(i, 'evidence', v)} />
                  <Grow aria-label={`${RULE_LABEL[r.rule]} note`} placeholder="Note" value={r.note} onChange={(v) => setRule(i, 'note', v)} />
                </>
              ) : (
                <>
                  {r.evidence ? <p className="rule-evidence">{r.evidence}</p> : <p className="rule-evidence is-none">No evidence in the application.</p>}
                  {r.note && <p className="rule-note">{r.note}</p>}
                </>
              )}
            </li>
          ))}
        </ul>
      </section>

      <ListSection title="Unverified" editing={editing} value={p.unverified} onChange={(v) => set('unverified', v)} empty="Nothing flagged." />
      <ListSection title="Questions to ask" editing={editing} value={p.questions} onChange={(v) => set('questions', v)} empty="None." />

      <section className="draft-section">
        <h3 className="field-label mono">Web checks</h3>
        {p.web_checks.length === 0 && <p className="muted">No web checks.</p>}
        <ul className="web-list">
          {p.web_checks.map((w, i) => (
            <li key={i}>
              {editing ? (
                <>
                  <input className="edit-input mono" aria-label="Search query" value={w.query} onChange={(e) => setWeb(i, 'query', e.target.value)} />
                  <Grow aria-label="Finding" value={w.finding} onChange={(v) => setWeb(i, 'finding', v)} />
                </>
              ) : (
                <>
                  <div className="web-query mono">{w.query}</div>
                  <div className="web-finding">{w.finding}</div>
                </>
              )}
            </li>
          ))}
        </ul>
      </section>

      <ListSection title="Sources" editing={editing} value={p.sources} onChange={(v) => set('sources', v)} empty="None listed." small />

      {error && <p className="form-error" role="alert">{error}</p>}

      {!open && (
        <p className={`resolved-line mono res-${item.resolution}`}>
          {RESOLUTION_LABEL[item.resolution] || 'Resolved'} {timeLabel(item.resolved_at)}
          {task?.review_note ? `. Note: ${task.review_note}` : ''}
        </p>
      )}

      {open && mode === 'send_back' && (
        <div className="send-back">
          <label className="field-label mono" htmlFor="sb-note">What should change?</label>
          <Grow id="sb-note" value={note} onChange={setNote} placeholder="A short note on what was off" maxLength={1000} autoFocus />
        </div>
      )}

      {open && (
        <div className="draft-actions">
          <div className="card-actions">
            {mode === 'view' && (
              <>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act({ action: 'approve' })}>Approve page</button>
                <button type="button" className="btn btn-secondary" disabled={busy} onClick={startEdit}>Edit</button>
                <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => { setError(''); setMode('send_back'); }}>Send back</button>
              </>
            )}
            {mode === 'edit' && (
              <>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={saveEdited}>Approve page</button>
                <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => { setError(''); setMode('view'); }}>Cancel edit</button>
              </>
            )}
            {mode === 'send_back' && (
              <>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={sendBack}>Send back</button>
                <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => { setError(''); setMode('view'); }}>Cancel</button>
              </>
            )}
          </div>
          <p className="fine-print">
            {mode === 'send_back'
              ? 'Your note is logged with the draft. Redrafting is not built yet. Nothing is sent to anyone.'
              : 'This approves the draft, not the applicant. Nothing is sent to anyone.'}
          </p>
        </div>
      )}
    </article>
  );
}

function ListSection({ title, editing, value, onChange, empty, small }) {
  return (
    <section className={`draft-section ${small ? 'is-small' : ''}`}>
      <h3 className="field-label mono">{title}</h3>
      {editing ? (
        <>
          <Grow aria-label={`${title}, one per line`} value={value} onChange={onChange} />
          <div className="field-hint">One per line.</div>
        </>
      ) : value.length ? (
        <ul className="plain-list">
          {value.map((v, i) => (
            <li key={i}>{v}</li>
          ))}
        </ul>
      ) : (
        <p className="muted">{empty}</p>
      )}
    </section>
  );
}
