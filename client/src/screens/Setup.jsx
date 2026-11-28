import { useState } from 'react';
import { api } from '../api.js';
import { Moon, PersonDot } from '../components/Node.jsx';

export default function Setup({ companyName, onDone }) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const tooShort = password.length > 0 && password.length < 8;
  const ready = name.trim().length > 0 && password.length >= 8 && !busy;

  async function submit(e) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    try {
      await api.setup(name.trim(), password);
      onDone();
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <main className="gate">
      <form className="card gate-card" onSubmit={submit} noValidate>
        <div className="gate-mark" aria-hidden="true">
          <PersonDot size={22} />
          <span className="gate-line" />
          <Moon size={26} dim />
        </div>
        <h1 className="gate-title">Nightshift</h1>
        <p className="gate-sub">{companyName ? `Set up ${companyName}.` : 'Set up your company.'} It starts with you and one Chief.</p>

        <label className="field">
          <span className="field-label mono">Your name</span>
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoComplete="name"
            maxLength={60}
            autoFocus
            required
          />
        </label>
        <label className="field">
          <span className="field-label mono">Password</span>
          <input
            className="input"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            minLength={8}
            aria-describedby="pw-hint"
            required
          />
          <span id="pw-hint" className={`field-hint ${tooShort ? 'is-warn' : ''}`}>8 characters or more.</span>
        </label>

        {error && <p className="form-error" role="alert">{error}</p>}

        <button className="btn btn-primary btn-block" type="submit" disabled={!ready}>
          {busy ? 'Starting' : 'Start'}
        </button>
      </form>
    </main>
  );
}
