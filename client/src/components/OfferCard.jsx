import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.js';
import { Moon } from './Node.jsx';
import { emergeFrom, flyInto } from '../motion.js';
import { startGoogleSignIn } from '../google.js';

// What saying yes means, in one plain line. The offer text itself comes from the server.
const RUNG_MEANS = {
  copilot: 'At Co-pilot it can ask to take an action. Every ask waits for you, on the page it came with.',
  solo: 'At Solo its results ship without review. One in five still comes to you as a sample. Actions need a Keyring grant.',
  silent: 'At Silent nothing comes to you for review. Actions still need a Keyring grant.',
};

function explain(offer) {
  const s = offer.subject || {};
  switch (offer.module) {
    case 'trust_ladder': {
      const to = String(s.to || s.next_rung || '').toLowerCase().replace(/[^a-z]/g, '');
      return RUNG_MEANS[to] || '';
    }
    case 'roster':
      return 'A specialist takes every task of this type from now on and learns from your edits.';
    case 'keyring':
      return 'The grant covers this one action, ends on its own, and you can revoke it any time.';
    case 'drafts':
      return 'One list of every draft, newest first, with search. Copy and Save to folder stay on every draft page.';
    case 'scoreboard':
      return 'The test: close the laptop for an afternoon while the agents keep working.';
    case 'google':
      return 'You sign in at Google next. After that, a draft goes to your Gmail drafts or a Drive folder only when you press the button. Nothing is ever sent: you press Send in Gmail yourself. Applicant pages never go to Google.';
    default:
      return '';
  }
}

function defaultsFor(offer) {
  const out = {};
  for (const f of offer.tweak_fields || []) {
    const v = offer.subject?.[f.key];
    out[f.key] = v == null ? '' : String(v);
  }
  return out;
}

const SNOOZE_DAYS = 3; // founder.json limits.snooze_days; State does not carry it.

export default function OfferCard({ offer, chiefName, chiefRef, onDone }) {
  const fields = offer.tweak_fields || [];
  const defaults = useMemo(() => defaultsFor(offer), [offer]);
  const [values, setValues] = useState(defaults);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // Gmail and Drive: the offer is answered, but Google's sign-in could not start. Only retry that.
  const [connectOnly, setConnectOnly] = useState(false);
  const cardRef = useRef(null);

  useEffect(() => {
    emergeFrom(cardRef.current, chiefRef?.current);
    // Only when this offer first shows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const problems = {};
  for (const f of fields) {
    const raw = String(values[f.key] ?? '').trim();
    const required = f.required || offer.requires_tweak;
    if (!raw) {
      if (required) problems[f.key] = 'required';
      continue;
    }
    if (f.type === 'int') {
      const n = Number(raw);
      if (!Number.isInteger(n)) problems[f.key] = 'Whole number';
      else if (f.min != null && n < f.min) problems[f.key] = `At least ${f.min}`;
      else if (f.max != null && n > f.max) problems[f.key] = `At most ${f.max}`;
    } else if (f.max != null && raw.length > f.max) {
      problems[f.key] = `At most ${f.max} characters`;
    }
  }
  const ready = Object.keys(problems).length === 0;

  async function answer(kind) {
    if (busy) return;
    setBusy(true);
    setError('');
    let payloadAnswer = kind;
    let tweak;
    if (kind !== 'snoozed') {
      const changed = fields.filter((f) => String(values[f.key] ?? '').trim() !== String(defaults[f.key] ?? '').trim());
      if (offer.requires_tweak || changed.length) {
        payloadAnswer = 'tweaked';
        tweak = {};
        for (const f of fields) {
          const raw = String(values[f.key] ?? '').trim();
          if (!raw) continue;
          tweak[f.key] = f.type === 'int' ? Number(raw) : raw;
        }
      } else {
        payloadAnswer = 'accepted';
      }
    }
    try {
      await api.answerOffer(offer.id, payloadAnswer, tweak);
    } catch (err) {
      setError(err.message);
      setBusy(false);
      return;
    }
    // Accepting Gmail and Drive opens Google's sign-in straight away (the page leaves for Google).
    if (offer.module === 'google' && payloadAnswer !== 'snoozed') {
      await connectGoogle();
      return;
    }
    await flyInto(cardRef.current, chiefRef?.current, 320);
    onDone?.();
  }

  async function connectGoogle() {
    setBusy(true);
    setError('');
    try {
      await startGoogleSignIn();
    } catch (err) {
      setConnectOnly(true);
      setError(`${err.message} You can also press Connect Google in the header.`);
      setBusy(false);
    }
  }

  const why = explain(offer);
  const titleId = `offer-${offer.id}`;

  return (
    <section className="card offer-card" ref={cardRef} aria-labelledby={titleId}>
      <div className="from-chief offer-from">
        <Moon size={18} />
        <span className="mono">One offer from {chiefName || 'Chief'}</span>
      </div>
      <h2 id={titleId} className="offer-say">{offer.say}</h2>
      {why && <p className="offer-why">{why}</p>}

      {fields.length > 0 && (
        <div className="offer-fields">
          {fields.map((f) => {
            const id = `offer-${offer.id}-${f.key}`;
            const bad = problems[f.key] && problems[f.key] !== 'required' ? problems[f.key] : '';
            return (
              <div className={`offer-field type-${f.type}`} key={f.key}>
                <label className="field-label mono" htmlFor={id}>
                  {f.label}
                  {(f.required || offer.requires_tweak) && <span className="req"> (needed)</span>}
                </label>
                <input
                  id={id}
                  className="input"
                  type={f.type === 'int' ? 'number' : 'text'}
                  inputMode={f.type === 'int' ? 'numeric' : undefined}
                  min={f.type === 'int' ? f.min : undefined}
                  max={f.type === 'int' ? f.max : undefined}
                  maxLength={f.type !== 'int' && f.max ? f.max : undefined}
                  value={values[f.key] ?? ''}
                  placeholder={f.key === 'name' ? 'Like Ledger or Scout' : ''}
                  onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && ready) answer('accepted');
                  }}
                  autoComplete="off"
                  aria-invalid={Boolean(bad)}
                />
                {bad && <span className="field-hint is-warn">{bad}</span>}
              </div>
            );
          })}
        </div>
      )}

      {error && <p className="form-error" role="alert">{error}</p>}

      {connectOnly ? (
        <div className="card-actions offer-actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={connectGoogle}>
            Connect Google
          </button>
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => onDone?.()}>
            Later
          </button>
        </div>
      ) : (
      <div className="card-actions offer-actions">
        <button type="button" className="btn btn-primary" disabled={busy || !ready} onClick={() => answer('accepted')}>
          {offer.cta || 'Accept'}
        </button>
        <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => answer('snoozed')}>
          Not now
        </button>
        <span className="card-aside mono offer-snooze">Snooze {SNOOZE_DAYS} days</span>
      </div>
      )}
    </section>
  );
}
