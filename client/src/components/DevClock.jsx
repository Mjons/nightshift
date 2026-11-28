import { useState } from 'react';
import { api } from '../api.js';

// Only shown when the server runs with the dev clock on. Moves the server's clock forward.
export default function DevClock({ onMoved }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function move(hours) {
    setBusy(true);
    setError('');
    try {
      await api.devClock(hours);
      await onMoved?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="devclock mono" role="group" aria-label="Dev clock" title={error || 'Moves the server clock forward. Development only.'}>
      <span className="devclock-label">Dev clock</span>
      <button type="button" className="devclock-btn" disabled={busy} onClick={() => move(4)}>+4 h</button>
      <button type="button" className="devclock-btn" disabled={busy} onClick={() => move(24)}>+1 day</button>
      {error && <span className="devclock-err" role="alert">failed</span>}
    </div>
  );
}
