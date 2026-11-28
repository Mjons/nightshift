import { useId } from 'react';

// A module that exists but has not been earned yet. Not clickable: it only explains itself.
export default function LockedCard({ title, hint }) {
  const id = useId();
  return (
    <div className="locked-card" tabIndex={0} aria-describedby={id}>
      <div className="locked-top">
        <svg className="lock" width="12" height="14" viewBox="0 0 12 14" aria-hidden="true" focusable="false">
          <rect x="1" y="6" width="10" height="7.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.3" />
          <path d="M3.4 6V4.3a2.6 2.6 0 0 1 5.2 0V6" fill="none" stroke="currentColor" strokeWidth="1.3" />
        </svg>
        <span className="mono locked-kicker">Locked</span>
      </div>
      <div className="locked-title">{title}</div>
      <div id={id} className="locked-hint" role="note">{hint}</div>
    </div>
  );
}
