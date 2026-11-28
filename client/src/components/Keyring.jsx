import { useState } from 'react';
import { api } from '../api.js';
import { durationLabel, timeLeft, useTick } from '../time.js';

const STATUS_LABEL = { active: 'Active', expired: 'Expired', revoked: 'Revoked' };

export default function Keyring({ keyring, actionsBlocked, onChanged }) {
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState('');
  useTick(60000);
  const grants = keyring?.grants || [];

  async function revoke(id) {
    setBusyId(id);
    setError('');
    try {
      await api.revokeGrant(id);
      await onChanged?.();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="card side-card keyring" aria-labelledby="keyring-title">
      <h2 id="keyring-title" className="side-title mono">Keyring</h2>
      {actionsBlocked > 0 && (
        <p className="kr-blocked">
          {actionsBlocked === 1 ? '1 action is' : `${actionsBlocked} actions are`} waiting for access.
        </p>
      )}
      {grants.length === 0 ? (
        <p className="muted">No access granted yet. Agents ask here before they can act.</p>
      ) : (
        <ul className="kr-list">
          {grants.map((g) => {
            const left = g.status === 'active' ? timeLeft(g.expires_at) : null;
            return (
              <li key={g.id} className={`kr-grant status-${g.status}`}>
                <div className="kr-top">
                  <span className="kr-agent">{g.agent_name}</span>
                  <span className={`kr-status mono status-${g.status}`}>{STATUS_LABEL[g.status] || g.status}</span>
                </div>
                <div className="kr-action">May {g.action_label}</div>
                <div className="kr-meta mono">
                  <span>{g.scope}</span>
                  {left != null && <span>{left > 0 ? `${durationLabel(left)} left` : 'Ending now'}</span>}
                </div>
                {g.status === 'active' && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-small kr-revoke"
                    disabled={busyId === g.id}
                    onClick={() => revoke(g.id)}
                    aria-label={`Revoke ${g.agent_name}: ${g.action_label}`}
                  >
                    Revoke
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      <p className="fine-print">Keys are stored encrypted. Agents never see them.</p>
    </section>
  );
}
