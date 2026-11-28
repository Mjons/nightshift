import { useState } from 'react';
import { api } from '../api.js';
import { Moon, PersonDot } from '../components/Node.jsx';
import { CompanyAccess, CompanyBasics, useCompanyForm } from '../components/CompanyFields.jsx';

// CONTRACTS.md C.1 and C.4: you, then your company. The company part is shared with the
// New company modal (M.7), in components/CompanyFields.jsx.
export default function Setup({ onDone }) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const form = useCompanyForm();

  const tooShort = password.length > 0 && password.length < 8;
  const ready = name.trim().length > 0 && password.length >= 8 && form.valid && !busy;

  async function submit(e) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    form.setFolderError('');
    try {
      await api.setup(name.trim(), password, form.payload());
      onDone();
    } catch (err) {
      if (!form.takeError(err)) setError(err.message);
      setBusy(false);
    }
  }

  return (
    <main className="gate gate-setup">
      <form className="card gate-card setup-card" onSubmit={submit} noValidate>
        <header className="setup-head">
          <div className="gate-mark" aria-hidden="true">
            <PersonDot size={18} />
            <span className="gate-line" />
            <Moon size={22} dim />
          </div>
          <div>
            <h1 className="gate-title">Nightshift</h1>
            <p className="gate-sub">Set up your company. It starts with you and one Chief.</p>
          </div>
        </header>

        <div className="setup-cols">
          <div className="setup-col">
            <fieldset className="setup-group">
              <legend className="setup-legend mono">You</legend>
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
            </fieldset>

            <CompanyBasics form={form} />
          </div>

          <div className="setup-col">
            <CompanyAccess form={form} />
          </div>
        </div>

        {error && <p className="form-error" role="alert">{error}</p>}

        <div className="setup-foot">
          <span className="card-aside">You can edit red lines later, on the brief card.</span>
          <button className="btn btn-primary setup-start" type="submit" disabled={!ready}>
            {busy ? 'Starting' : 'Start'}
          </button>
        </div>
      </form>
    </main>
  );
}
