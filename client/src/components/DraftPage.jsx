import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { googleHref, startGoogleSignIn } from '../google.js';
import { AgentSquare } from './Node.jsx';
import { kindLabel, RESOLUTION_LABEL, timeLabel } from './Inbox.jsx';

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

// A general draft (Drafter or a specialist) has a `draft` text and no rule checks.
export function isGeneralDraft(result) {
  return Boolean(result) && typeof result === 'object' && typeof result.draft === 'string' && !Array.isArray(result.rule_checks);
}

// Detail view for one Needs You item. Draft pages get the full page; spend caps and errors get a short card.
// `google` is State's google (null unless Google is set up here and this is not the High Signal
// sample). Only general drafts get the Google buttons: applicant pages never go to Google.
export default function ItemDetail({ item, task, onBack, onResolve, google = null }) {
  if (!item) return null;
  if (item.kind === 'draft_review') {
    const result = task?.result || item.body?.result || item.body?.page;
    if (isGeneralDraft(result)) return <GeneralDraftPage item={item} task={task} result={result} onBack={onBack} onResolve={onResolve} google={google} />;
    return <DraftPage item={item} task={task} onBack={onBack} onResolve={onResolve} />;
  }
  return <SmallItem item={item} task={task} onBack={onBack} onResolve={onResolve} />;
}

export function isSampled(item, task) {
  return Boolean(task?.sampled || item?.body?.sampled);
}

export function SampledTag() {
  return (
    <span className="sampled-tag mono" title="This agent ships on its own at Solo. This result was picked for a check.">
      Sampled
    </span>
  );
}

const ACTION_STATE = {
  waiting: 'Waits for your approval',
  approved: 'Approved, running',
  done: 'Done',
  declined: 'Declined',
  failed: 'Failed',
  blocked: 'Waiting for access. It runs once you grant it in the Keyring.',
};

function attachedActions(item) {
  const list = item.body?.actions;
  return Array.isArray(list) ? list : [];
}

function actionText(a) {
  if (a.action === 'mark_reviewed') return 'Mark this applicant reviewed';
  return a.label || a.action;
}

// The outward actions riding on a co-pilot draft. Approving the page approves them.
function ActionsNote({ actions, open }) {
  if (!actions.length) return null;
  return (
    <section className="draft-section actions-note" aria-label="Attached actions">
      <h3 className="field-label mono">{open ? 'Asks to' : 'Actions'}</h3>
      <ul className="action-list">
        {actions.map((a) => {
          const st = a.state || (open ? 'waiting' : null);
          return (
            <li key={a.id || a.action} className={`action-row state-${st || 'none'}`}>
              <span className="action-name">{actionText(a)}</span>
              {st && <span className="action-state">{ACTION_STATE[st] || st}</span>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function approveCopy(actions, subject) {
  if (!actions.length) return null;
  if (actions.length === 1 && actions[0].action === 'mark_reviewed') {
    return {
      label: 'Approve page and mark reviewed',
      fine: `Marks ${subject || 'this applicant'} as reviewed in the applications list. Nothing is sent to anyone.`,
    };
  }
  return {
    label: actions.length === 1 ? 'Approve and run 1 action' : `Approve and run ${actions.length} actions`,
    fine: 'Approving runs the actions listed above. Nothing else is sent to anyone.',
  };
}

// "Always do this" under a send-back note (Phase 1.6): off by default. When on, the note also
// becomes a standing rule for this agent on this kind of work. It is still kept as a lesson.
const RULE_MAX = 300;
function AlwaysSwitch({ on, onChange, note }) {
  const hint = useId();
  const long = on && note.trim().length > RULE_MAX;
  return (
    <div className="always-row">
      <label className="switch-row">
        <input type="checkbox" className="switch-input" role="switch" checked={on}
          onChange={(e) => onChange(e.target.checked)} aria-describedby={hint} />
        <span className="switch" aria-hidden="true" />
        <span className="field-label mono switch-label">Always do this</span>
        <span className={`switch-state mono ${on ? 'is-on' : ''}`}>{on ? 'On' : 'Off'}</span>
      </label>
      <span id={hint} className={`field-hint ${long ? 'is-warn' : ''}`}>
        {long
          ? `A standing rule can be at most ${RULE_MAX} characters. This note has ${note.trim().length}.`
          : "Also keep this note as a standing rule for this agent on this kind of work. It reaches every later run. You can remove it in the agent's settings."}
      </span>
    </div>
  );
}

function BackBar({ onBack, item }) {
  return (
    <div className="detail-back">
      <button type="button" className="btn-link mono" onClick={onBack}>
        <span aria-hidden="true">&larr; </span>Needs You
      </button>
      <span className="mono detail-kind">{kindLabel(item)}</span>
    </div>
  );
}

function SmallItem({ item, onBack, onResolve }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const open = item.state === 'open';
  const isCap = item.kind === 'spend_cap';
  // The cap of all companies together (CONTRACTS.md M.4) words itself; raising works the same.
  const isTotal = isCap && item.body?.scope === 'total';
  const totalCap = Number(item.body?.cap_usd);
  const message = isTotal
    ? Number.isFinite(totalCap)
      ? `All your companies together reached $${totalCap.toFixed(2)} today.`
      : "All your companies together reached today's cap."
    : item.body?.message || '';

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
  const [always, setAlways] = useState(false);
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
    if (always && note.trim().length > RULE_MAX) {
      setError(`A standing rule can be at most ${RULE_MAX} characters. Shorten the note, or turn off Always do this.`);
      return;
    }
    act(always ? { action: 'send_back', note: note.trim(), always: true } : { action: 'send_back', note: note.trim() });
  }

  const set = (k, v) => setDraft((d) => ({ ...d, [k]: v }));
  const setRule = (i, k, v) =>
    setDraft((d) => ({ ...d, rule_checks: d.rule_checks.map((r, j) => (j === i ? { ...r, [k]: v } : r)) }));
  const setWeb = (i, k, v) =>
    setDraft((d) => ({ ...d, web_checks: d.web_checks.map((w, j) => (j === i ? { ...w, [k]: v } : w)) }));

  const editing = mode === 'edit';
  const p = editing ? draft : page;
  const actions = attachedActions(item);
  const withActions = open ? approveCopy(actions, item.subject_label) : null;

  return (
    <article className={`card draft-page ${editing ? 'is-editing' : ''}`} aria-labelledby="draft-name">
      <BackBar onBack={onBack} item={item} />

      <div className="draft-who">
        <h2 id="draft-name" className="draft-name">{item.subject_label || page.applicant_id}</h2>
        <span className="draft-by mono">
          {isSampled(item, task) && <SampledTag />}
          <AgentSquare size={9} /> Drafted by {item.body?.agent_name || 'an agent'}
          {task?.simulated ? ' (simulated)' : ''}
        </span>
      </div>

      {!editing && <DraftTools key={item.id} itemId={item.id} />}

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

      <ActionsNote actions={actions} open={open} />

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
          <AlwaysSwitch on={always} onChange={setAlways} note={note} />
        </div>
      )}

      {open && (
        <div className="draft-actions">
          <div className="card-actions">
            {mode === 'view' && (
              <>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act({ action: 'approve' })}>
                  {withActions ? withActions.label : 'Approve page'}
                </button>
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
              ? `Your note is logged with the draft and kept as a lesson${always ? ' and a standing rule' : ''}.${actions.length ? ' The attached action is declined.' : ''} Nothing is sent to anyone.`
              : mode === 'edit' && actions.length
                ? 'An edited page is approved without its action. This approves the draft, not the applicant. Nothing is sent to anyone.'
                : withActions
                  ? withActions.fine
                  : 'This approves the draft, not the applicant. Nothing is sent to anyone.'}
          </p>
        </div>
      )}
    </article>
  );
}

function normalizeGeneral(r) {
  return {
    title: r?.title || '',
    summary: r?.summary || '',
    draft: r?.draft || '',
    assumptions: r?.assumptions || [],
    questions: r?.questions || [],
    sources: r?.sources || [],
  };
}

const DRAFT_MAX = 6000;

// GeneralDraft: title, summary, the draft as plain text, assumptions, questions, sources.
function GeneralDraftPage({ item, task, result, onBack, onResolve, google }) {
  const page = normalizeGeneral(result);
  const [mode, setMode] = useState('view'); // view | edit | send_back
  const [draft, setDraft] = useState(null);
  const [note, setNote] = useState('');
  const [always, setAlways] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const open = item.state === 'open';
  const actions = attachedActions(item);
  const withActions = open ? approveCopy(actions, item.subject_label) : null;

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

  function startEdit() {
    setDraft({
      ...page,
      assumptions: toLines(page.assumptions),
      questions: toLines(page.questions),
      sources: toLines(page.sources),
    });
    setError('');
    setMode('edit');
  }

  function saveEdited() {
    if (!draft.title.trim() || !draft.summary.trim() || !draft.draft.trim()) {
      setError('Title, summary and the draft cannot be empty.');
      return;
    }
    if (draft.draft.length > DRAFT_MAX) {
      setError(`The draft can be at most ${DRAFT_MAX} characters.`);
      return;
    }
    act({
      action: 'approve_edited',
      edited_result: {
        title: draft.title.trim(),
        summary: draft.summary.trim(),
        draft: draft.draft.replace(/\s+$/, ''),
        assumptions: fromLines(draft.assumptions),
        questions: fromLines(draft.questions),
        sources: fromLines(draft.sources),
      },
    });
  }

  function sendBack() {
    if (!note.trim()) {
      setError('Add a short note so the agent knows what to fix.');
      return;
    }
    if (always && note.trim().length > RULE_MAX) {
      setError(`A standing rule can be at most ${RULE_MAX} characters. Shorten the note, or turn off Always do this.`);
      return;
    }
    act(always ? { action: 'send_back', note: note.trim(), always: true } : { action: 'send_back', note: note.trim() });
  }

  const set = (k, v) => setDraft((d) => ({ ...d, [k]: v }));
  const editing = mode === 'edit';
  const p = editing ? draft : page;

  return (
    <article className={`card draft-page general-draft ${editing ? 'is-editing' : ''}`} aria-labelledby="gd-title">
      <BackBar onBack={onBack} item={item} />
      <div className="draft-who">
        <span className="draft-by mono">
          {isSampled(item, task) && <SampledTag />}
          <AgentSquare size={9} /> Drafted by {item.body?.agent_name || 'Drafter'}
          {task?.simulated ? ' (simulated)' : ''}
        </span>
      </div>

      {!editing && <DraftTools key={item.id} itemId={item.id} google={google} />}

      {editing ? (
        <>
          <label className="field-label mono" htmlFor="gd-ed-title">Title</label>
          <Grow id="gd-ed-title" value={p.title} onChange={(v) => set('title', v)} className="edit-input edit-headline" />
          <label className="field-label mono" htmlFor="gd-ed-summary">Summary</label>
          <Grow id="gd-ed-summary" value={p.summary} onChange={(v) => set('summary', v)} />
          <label className="field-label mono" htmlFor="gd-ed-draft">Draft</label>
          <Grow id="gd-ed-draft" value={p.draft} onChange={(v) => set('draft', v)} className="edit-input gd-draft-edit" />
          <div className={`field-hint ${p.draft.length > DRAFT_MAX ? 'is-warn' : ''}`}>{p.draft.length} / {DRAFT_MAX}</div>
        </>
      ) : (
        <>
          <h2 id="gd-title" className="draft-name gd-title">{p.title || item.subject_label}</h2>
          {item.subject_label && !(p.title || '').includes(item.subject_label) && <p className="gd-for mono">For: {item.subject_label}</p>}
          <p className="draft-summary">{p.summary}</p>
          <section className="draft-section" aria-label="The draft">
            <h3 className="field-label mono">Draft</h3>
            <div className="gd-draft">{p.draft}</div>
          </section>
        </>
      )}

      <ListSection title="Assumptions" editing={editing} value={p.assumptions} onChange={(v) => set('assumptions', v)} empty="None." />
      <ListSection title="Questions for you" editing={editing} value={p.questions} onChange={(v) => set('questions', v)} empty="None." />
      <ListSection title="Sources" editing={editing} value={p.sources} onChange={(v) => set('sources', v)} empty="None listed." small />

      <ActionsNote actions={actions} open={open} />

      {error && <p className="form-error" role="alert">{error}</p>}

      {!open && (
        <p className={`resolved-line mono res-${item.resolution}`}>
          {RESOLUTION_LABEL[item.resolution] || 'Resolved'} {timeLabel(item.resolved_at)}
          {task?.review_note ? `. Note: ${task.review_note}` : ''}
        </p>
      )}

      {open && mode === 'send_back' && (
        <div className="send-back">
          <label className="field-label mono" htmlFor="gd-sb-note">What should change?</label>
          <Grow id="gd-sb-note" value={note} onChange={setNote} placeholder="A short note on what was off" maxLength={1000} autoFocus />
          <AlwaysSwitch on={always} onChange={setAlways} note={note} />
        </div>
      )}

      {open && (
        <div className="draft-actions">
          <div className="card-actions">
            {mode === 'view' && (
              <>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act({ action: 'approve' })}>
                  {withActions ? withActions.label : 'Approve'}
                </button>
                <button type="button" className="btn btn-secondary" disabled={busy} onClick={startEdit}>Edit</button>
                <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => { setError(''); setMode('send_back'); }}>Send back</button>
              </>
            )}
            {mode === 'edit' && (
              <>
                <button type="button" className="btn btn-primary" disabled={busy} onClick={saveEdited}>Approve edited</button>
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
              ? `Your note is logged with the draft and kept as a lesson${always ? ' and a standing rule' : ''}. Nothing is sent to anyone.`
              : withActions && mode === 'view'
                ? withActions.fine
                : 'Approving keeps the draft for you to use. Nothing is sent to anyone.'}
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

// The old copy command, run inside the click. Synchronous, so it keeps the click's permission.
function copyCommand(text) {
  const el = document.createElement('textarea');
  el.value = text;
  el.setAttribute('readonly', '');
  el.style.position = 'fixed';
  el.style.top = '-1000px';
  el.style.opacity = '0';
  document.body.appendChild(el);
  el.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  el.remove();
  return ok;
}

// Puts text on the clipboard: the copy command first (it answers at once), then the clipboard API,
// which some browsers leave waiting on a permission prompt, so it gets two seconds. -> true when it worked.
async function writeClipboard(text) {
  if (copyCommand(text)) return true;
  try {
    return await Promise.race([
      navigator.clipboard.writeText(text).then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 2000)),
    ]);
  } catch {
    return false;
  }
}

// Copy and Save to folder, on every draft page (open or done, page or general draft). Both use the
// server's one renderer, so the clipboard and the file carry the same text. With Google connected,
// a general draft also gets Put in Gmail drafts and Save to Drive.
function DraftTools({ itemId, google = null }) {
  const [text, setText] = useState(null);
  const [copied, setCopied] = useState(false); // false | 'yes' | 'no'
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(null);
  const [error, setError] = useState('');
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    // Fetched ahead, so the copy runs inside the click and the browser allows it.
    api
      .draftText(itemId)
      .then((d) => alive.current && setText(d.text))
      .catch(() => {});
    return () => {
      alive.current = false;
    };
  }, [itemId]);

  async function copy() {
    setError('');
    let t = text;
    if (t == null) {
      try {
        t = (await api.draftText(itemId)).text;
      } catch {
        t = null;
      }
    }
    const ok = t != null && (await writeClipboard(t));
    // Copying is the owner's action, so it goes in the log. Losing the log line never fails the copy.
    if (ok) api.draftCopied(itemId).catch(() => {});
    if (!alive.current) return;
    setCopied(ok ? 'yes' : 'no');
    setTimeout(() => alive.current && setCopied((c) => (c === 'yes' ? false : c)), 2500);
  }

  async function save() {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const r = await api.exportDraft(itemId);
      if (alive.current) setSaved(r);
    } catch (err) {
      if (alive.current) setError(err.message);
    } finally {
      if (alive.current) setSaving(false);
    }
  }

  return (
    <div className="draft-tools">
      <div className="draft-tools-row">
        <button type="button" className="btn btn-secondary btn-small" onClick={copy} title="Copies the draft as plain text">

          {copied === 'yes' ? 'Copied' : 'Copy'}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-small"
          disabled={saving}
          onClick={save}
          title="Saves this draft as a .md file on this computer and shows where it went. Nothing is sent anywhere."
        >
          {saving ? 'Saving' : 'Save to folder'}
        </button>
      </div>
      <span className="sr-only" role="status">{copied === 'yes' ? 'Copied' : saved ? 'Saved' : ''}</span>
      {copied === 'no' && (
        <p className="draft-tools-note is-bad" role="alert">
          Could not copy. Your browser did not allow it. Use Save to folder, or select the text on the page and copy it.
        </p>
      )}
      {error && <p className="draft-tools-note is-bad" role="alert">{error}</p>}
      {google && <GoogleTools itemId={itemId} google={google} />}
      {saved && (
        <div className="draft-tools-note">
          <p>{saved.agents_read ? 'Saved in your company folder. The file is here:' : 'Saved. The file is here:'}</p>
          <p className="draft-tools-path">{saved.path}</p>
          <p className="draft-tools-fine">
            {saved.agents_read
              ? 'Agents can read your company folder, so later runs can read this draft. Nothing was sent anywhere.'
              : "Saved in Nightshift's own exports folder. Agents never read it. Nothing was sent anywhere."}
            {saved.reason === 'workspace'
              ? " Your company folder is inside Nightshift's shared workspace, where other companies' agents read, so the draft went here instead."
              : ''}
          </p>
        </div>
      )}
    </div>
  );
}

// Plain addresses, commas between, at most 10. The server checks again and has the last word.
const TO_MAX = 10;
const ADDRESS = /^[^\s@,<>"]+@[^\s@,<>"]+\.[^\s@,<>"]+$/;
function toProblem(raw) {
  const parts = raw.split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length > TO_MAX) return `At most ${TO_MAX} addresses.`;
  const bad = parts.find((x) => !ADDRESS.test(x));
  return bad ? `"${bad.slice(0, 60)}" is not a plain email address.` : '';
}

// Put in Gmail drafts and Save to Drive. Only shown with Google connected; a reconnect line instead
// when Google asked to sign in again. Nothing here ever sends anything.
function GoogleTools({ itemId, google }) {
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(''); // 'gmail' | 'drive' | 'reconnect' | ''
  const [gmail, setGmail] = useState(null);
  const [drive, setDrive] = useState(null);
  const [error, setError] = useState('');
  const alive = useRef(true);
  const toId = useId();
  const hintId = useId();
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function reconnect() {
    if (busy) return;
    setBusy('reconnect');
    setError('');
    try {
      await startGoogleSignIn();
    } catch (err) {
      if (alive.current) {
        setError(err.message);
        setBusy('');
      }
    }
  }

  if (google.status === 'needs_reconnect') {
    return (
      <div className="draft-tools-google">
        <p className="draft-tools-note">Google asks you to sign in again before drafts can go to Gmail or Drive.</p>
        <div className="draft-tools-row">
          <button type="button" className="btn btn-secondary btn-small" disabled={Boolean(busy)} onClick={reconnect}>
            {busy === 'reconnect' ? 'Opening Google' : 'Reconnect Google'}
          </button>
        </div>
        {error && <p className="draft-tools-note is-bad" role="alert">{error}</p>}
      </div>
    );
  }
  if (!google.connected) return null;

  const problem = toProblem(to);

  async function toGmail() {
    if (busy || problem) return;
    setBusy('gmail');
    setError('');
    setGmail(null);
    try {
      const r = await api.gmailDraft(itemId, to.trim());
      if (alive.current) setGmail(r);
    } catch (err) {
      if (alive.current) setError(err.message);
    } finally {
      if (alive.current) setBusy('');
    }
  }

  async function toDrive() {
    if (busy) return;
    setBusy('drive');
    setError('');
    setDrive(null);
    try {
      const r = await api.driveSave(itemId);
      if (alive.current) setDrive(r);
    } catch (err) {
      if (alive.current) setError(err.message);
    } finally {
      if (alive.current) setBusy('');
    }
  }

  const gmailHref = googleHref(gmail?.gmail_url);
  const docHref = googleHref(drive?.web_view_link);

  return (
    <div className="draft-tools-google">
      <div className="draft-tools-row">
        <button type="button" className="btn btn-secondary btn-small" disabled={Boolean(busy)} onClick={toDrive}
          title="Saves this draft as a Google Doc in the Drive folder Nightshift drafts">
          {busy === 'drive' ? 'Saving to Drive' : 'Save to Drive'}
        </button>
      </div>
      <label className="field-label mono" htmlFor={toId}>To (optional)</label>
      <div className="draft-tools-row">
        <input
          id={toId}
          className={`input draft-to ${problem ? 'is-bad' : ''}`}
          type="text"
          inputMode="email"
          autoComplete="off"
          spellCheck={false}
          maxLength={2000}
          value={to}
          placeholder="name@example.com, another@example.com"
          onChange={(e) => setTo(e.target.value)}
          aria-invalid={problem ? 'true' : undefined}
          aria-describedby={hintId}
        />
        <button type="button" className="btn btn-secondary btn-small" disabled={Boolean(busy) || Boolean(problem)} onClick={toGmail}>
          {busy === 'gmail' ? 'Putting in Gmail' : 'Put in Gmail drafts'}
        </button>
      </div>
      <span id={hintId} className={`field-hint ${problem ? 'is-warn' : ''}`}>
        {problem || 'Nothing is sent. The draft waits in your Gmail drafts until you press Send there.'}
      </span>
      <span className="sr-only" role="status">{gmail ? 'In your Gmail drafts' : drive ? 'Saved to Drive' : ''}</span>
      {error && <p className="draft-tools-note is-bad" role="alert">{error}</p>}
      {gmail && (
        <p className="draft-tools-note">
          In your Gmail drafts. Nothing was sent.{' '}
          {gmailHref && <a href={gmailHref} target="_blank" rel="noopener noreferrer">Open Gmail drafts</a>}
        </p>
      )}
      {drive && (
        <p className="draft-tools-note">
          Saved to Drive, in the folder {drive.folder || 'Nightshift drafts'}.{' '}
          {docHref && <a href={docHref} target="_blank" rel="noopener noreferrer">Open the doc</a>}
        </p>
      )}
    </div>
  );
}
