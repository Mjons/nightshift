import { useState } from 'react';
import { api } from '../api.js';
import { durationLabel, timeLeft, useTick } from '../time.js';

const WEEKDAY = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];

function dayLetter(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key || '');
  if (!m) return '';
  return WEEKDAY[new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getDay()];
}

const OUTCOME = {
  cleared: 'Cleared. You stayed away and the work kept moving.',
  interrupted: 'Interrupted. You stepped in during the afternoon. Try again another day.',
  ended_early: 'Ended early. You came back before the time was up.',
};

function Report({ boss }) {
  const r = boss.report || {};
  const shipped = r.shipped || [];
  const stalled = r.stalled || [];
  const waited = r.waited || [];
  return (
    <div className={`boss-report state-${boss.state}`}>
      <p className="boss-outcome">{OUTCOME[boss.state] || 'The afternoon is over.'}</p>
      <ReportList title="Shipped" tone="ship" rows={shipped.map((s) => s.label)} empty="Nothing shipped." />
      <ReportList
        title="Stalled"
        tone="stall"
        rows={stalled.map((s) => (s.why ? `${s.label}: ${s.why}` : s.label))}
        empty="Nothing stalled."
      />
      <ReportList title="Waited for you" tone="wait" rows={waited.map((w) => w.title)} empty="Nothing waited for you." />
    </div>
  );
}

function ReportList({ title, tone, rows, empty }) {
  return (
    <div className={`boss-list tone-${tone}`}>
      <div className="boss-list-head">
        <span className="mono">{title}</span>
        <span className="boss-list-n">{rows.length}</span>
      </div>
      {rows.length ? (
        <ul className="plain-list">
          {rows.map((t, i) => (
            <li key={i}>{t}</li>
          ))}
        </ul>
      ) : (
        <p className="muted small">{empty}</p>
      )}
    </div>
  );
}

export default function Scoreboard({ score, boss, bossAvailable, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const running = boss?.state === 'running';
  useTick(30000, running);

  const days = score?.by_day || [];
  const max = Math.max(1, ...days.map((d) => d.n || 0));

  async function act(fn) {
    setBusy(true);
    setError('');
    try {
      await fn();
      await onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const left = running ? timeLeft(boss.ends_at) : null;

  return (
    <section className="card side-card scoreboard" aria-labelledby="score-title">
      <h2 id="score-title" className="side-title mono">Scoreboard</h2>
      <div className="score-main">
        <span className="score-big">{score?.this_week ?? 0}</span>
        <span className="score-unit">tasks moved off you this week</span>
      </div>
      <p className="score-last mono">Last week {score?.last_week ?? 0}</p>
      {days.length > 0 && (
        <div className="score-bars" role="img" aria-label={days.map((d) => `${d.day}: ${d.n}`).join(', ')}>
          {days.map((d, i) => (
            <div className={`score-bar ${i === days.length - 1 ? 'is-today' : ''}`} key={d.day || i}>
              <span className="score-bar-track">
                <span className="score-bar-fill" style={{ height: `${Math.round(((d.n || 0) / max) * 100)}%` }} />
              </span>
              <span className="score-bar-day mono">{dayLetter(d.day)}</span>
            </div>
          ))}
        </div>
      )}

      {(running || boss || bossAvailable) && (
        <div className={`boss ${running ? 'is-running' : ''}`}>
          {running ? (
            <>
              <div className="boss-kicker mono">Offline afternoon</div>
              <p className="boss-left">
                {left > 0 ? `${durationLabel(left)} to go` : 'Wrapping up'}
              </p>
              <p className="boss-note">Agents keep working. Chief keeps the list. Nothing here needs you.</p>
              <div className="card-actions">
                <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => act(api.bossEnd)}>
                  I'm back
                </button>
              </div>
            </>
          ) : (
            <>
              {boss && boss.state !== 'running' && <Report boss={boss} />}
              {bossAvailable && (
                <>
                  {!boss && (
                    <p className="boss-note">
                      Close the laptop for an afternoon. Agents keep working. When you come back, you get the list.
                    </p>
                  )}
                  <div className="card-actions">
                    <button type="button" className="btn btn-primary" disabled={busy} onClick={() => act(api.bossStart)}>
                      Start an afternoon offline
                    </button>
                  </div>
                </>
              )}
            </>
          )}
          {error && <p className="form-error" role="alert">{error}</p>}
        </div>
      )}
    </section>
  );
}
