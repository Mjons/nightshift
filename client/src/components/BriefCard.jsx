import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Moon } from './Node.jsx';
import { emergeFrom, flyInto } from '../motion.js';

export const BRIEF_FIELDS = [
  ['goal', 'Goal'],
  ['done_looks_like', 'What done looks like'],
  ['limits', 'Limits'],
  ['check_in', 'Check-in'],
  ['access_needed', 'Access needed'],
];

function AutoText({ id, value, onChange, onBlur, readOnly }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [value]);
  return (
    <textarea
      id={id}
      ref={ref}
      className="brief-input"
      rows={1}
      value={value}
      readOnly={readOnly}
      onChange={(e) => onChange(e.target.value)}
      onBlur={onBlur}
    />
  );
}

export default function BriefCard({ brief, redLines, chiefName, chiefRef, emerge, onConfirmStart, onConfirmed, onClose, inboxOpen, onShowInbox }) {
  const [values, setValues] = useState(() => pick(brief));
  const [save, setSave] = useState('idle'); // idle | dirty | saving | saved | error
  const [saveError, setSaveError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [confirmError, setConfirmError] = useState('');
  // Stay in the editable look while the card flies to Chief, even if the new state lands first.
  const editable = brief.state === 'draft' || confirming;
  const dirty = useRef(new Set());
  const timer = useRef(null);
  const cardRef = useRef(null);
  const valuesRef = useRef(values);
  valuesRef.current = values;

  // Take server values for any field the owner is not editing right now.
  useEffect(() => {
    setValues((cur) => {
      const next = { ...cur };
      for (const [k] of BRIEF_FIELDS) if (!dirty.current.has(k)) next[k] = brief[k] ?? '';
      return next;
    });
  }, [brief]);

  useEffect(() => {
    if (emerge) emergeFrom(cardRef.current, chiefRef?.current);
    // Only on first show.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const flush = useCallback(async () => {
    clearTimeout(timer.current);
    if (!dirty.current.size) return true;
    const fields = {};
    for (const k of dirty.current) fields[k] = valuesRef.current[k];
    dirty.current = new Set();
    setSave('saving');
    try {
      await api.patchBrief(brief.id, fields);
      setSave(dirty.current.size ? 'dirty' : 'saved');
      setSaveError('');
      return true;
    } catch (err) {
      for (const k of Object.keys(fields)) dirty.current.add(k);
      setSave('error');
      setSaveError(err.message);
      return false;
    }
  }, [brief.id]);

  useEffect(() => () => clearTimeout(timer.current), []);

  function change(key, v) {
    setValues((cur) => ({ ...cur, [key]: v }));
    dirty.current.add(key);
    setSave('dirty');
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, 800);
  }

  async function confirm() {
    if (confirming) return;
    setConfirming(true);
    setConfirmError('');
    const ok = await flush();
    if (!ok) {
      setConfirming(false);
      return;
    }
    onConfirmStart?.();
    try {
      await api.confirmBrief(brief.id);
      await flyInto(cardRef.current, chiefRef?.current);
      onConfirmed?.(true);
    } catch (err) {
      setConfirmError(err.message);
      setConfirming(false);
      onConfirmed?.(false);
    }
  }

  const saveLabel = { saving: 'Saving', saved: 'Saved', dirty: 'Editing', error: 'Not saved' }[save] || '';

  return (
    <section className="card brief-card" ref={cardRef} aria-labelledby="brief-title">
      <header className="brief-head">
        <div className="from-chief">
          <Moon size={22} />
          <span className="mono">From {chiefName || 'Chief'}</span>
        </div>
        <div className="brief-head-right">
          {editable && saveLabel && (
            <span className={`save-state mono is-${save}`} aria-live="polite">{saveLabel}</span>
          )}
          {inboxOpen > 0 && onShowInbox && (
            <button type="button" className="btn-link mono" onClick={onShowInbox}>Needs You {inboxOpen}</button>
          )}
          {onClose && (
            <button type="button" className="btn-link mono" onClick={onClose}>Close</button>
          )}
        </div>
      </header>

      <h2 id="brief-title" className="card-title">{editable ? 'The brief' : 'Brief'}</h2>
      {brief.chief_note && <p className="chief-note">{brief.chief_note}</p>}
      {!editable && (
        <p className="brief-status mono">{statusLine(brief)}</p>
      )}

      <div className="brief-fields">
        {BRIEF_FIELDS.map(([key, label]) => (
          <div className="brief-field" key={key}>
            <label className="field-label mono" htmlFor={`brief-${key}`}>{label}</label>
            {editable ? (
              <AutoText id={`brief-${key}`} value={values[key]} onChange={(v) => change(key, v)} onBlur={flush} />
            ) : (
              <p id={`brief-${key}`} className="brief-text">{brief[key] || 'Not set'}</p>
            )}
          </div>
        ))}
      </div>

      {redLines?.length > 0 && (
        <div className="red-lines">
          <div className="field-label mono">Company red lines</div>
          <ul>
            {redLines.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
        </div>
      )}

      {saveError && <p className="form-error" role="alert">{saveError}</p>}
      {confirmError && <p className="form-error" role="alert">{confirmError}</p>}

      {editable && (
        <div className="brief-actions">
          <div className="card-actions">
            <button type="button" className="btn btn-primary" onClick={confirm} disabled={confirming}>
              {confirming ? 'Confirming' : 'Confirm brief'}
            </button>
            <span className="card-aside">Edit anything first. {chiefName || 'Chief'} starts once you confirm.</span>
          </div>
        </div>
      )}
    </section>
  );
}

function pick(b) {
  const o = {};
  for (const [k] of BRIEF_FIELDS) o[k] = b[k] ?? '';
  return o;
}

function statusLine(b) {
  if (b.state === 'completed') return 'Completed';
  if (b.state === 'confirmed') return 'Confirmed. Running now.';
  if (b.state === 'drafting') return 'Being drafted';
  return b.state;
}
