import { useState } from 'react';
import { api } from '../api.js';
import { Moon, PersonDot } from '../components/Node.jsx';

export default function Login({ companyName, onDone }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(e) {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.login(password);
      onDone();
    } catch (err) {
      setError(err.status === 401 ? 'That password did not match.' : err.message);
      setBusy(false);
    }
  }

  return (
    <main className="gate">
      <form className="card gate-card" onSubmit={submit} noValidate>
        <div className="gate-mark" aria-hidden="true">
          <PersonDot size={22} />
          <span className="gate-line is-lit" />
          <Moon size={26} />
        </div>
        <h1 className="gate-title">Nightshift</h1>
        <p className="gate-sub">{companyName ? `${companyName}. ` : ''}Welcome back.</p>
        <label className="field">
          <span className="field-label mono">Password</span>
          <input
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            autoFocus
            required
          />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
        <button className="btn btn-primary btn-block" type="submit" disabled={!password || busy}>
          {busy ? 'Signing in' : 'Sign in'}
        </button>
      </form>
    </main>
  );
}
