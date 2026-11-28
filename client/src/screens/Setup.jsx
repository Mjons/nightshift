import { useRef, useState } from 'react';
import { api } from '../api.js';
import { Moon, PersonDot } from '../components/Node.jsx';
import { DEFAULT_RED_LINES, hasKidLines, linesOf, redLinesProblem, withKidLines } from '../redlines.js';

// CONTRACTS.md C.1 and C.4: you, then your company. High Signal is only a sample template here.
const TEMPLATES = [
  { key: 'blank', label: 'My company' },
  { key: 'highsignal', label: 'High Signal sample (invented applicants)' },
];

export default function Setup({ onDone }) {
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [companyName, setCompanyName] = useState('');
  const [description, setDescription] = useState('');
  const [template, setTemplate] = useState('blank');
  const [folder, setFolder] = useState('');
  const [redLines, setRedLines] = useState(DEFAULT_RED_LINES.join('\n'));
  const [webSearch, setWebSearch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [folderError, setFolderError] = useState('');
  const folderRef = useRef(null);

  const sample = template === 'highsignal';
  const lines = linesOf(redLines);
  const linesProblem = sample ? '' : redLinesProblem(lines);
  const kidsAdded = hasKidLines(lines);
  const tooShort = password.length > 0 && password.length < 8;
  const ready = name.trim().length > 0 && password.length >= 8 && companyName.trim().length > 0 && !linesProblem && !busy;

  async function submit(e) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    setFolderError('');
    const company = {
      name: companyName.trim(),
      description: description.trim(),
      template,
      workspace_dir: folder.trim(),
      web_search: webSearch,
    };
    // The sample brings its own red lines.
    if (!sample) company.red_lines = lines;
    try {
      await api.setup(name.trim(), password, company);
      onDone();
    } catch (err) {
      if (err.code === 'bad_folder') {
        setFolderError(err.message);
        folderRef.current?.focus();
      } else {
        setError(err.message);
      }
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

            <fieldset className="setup-group">
              <legend className="setup-legend mono">Your company</legend>
              <label className="field">
                <span className="field-label mono">Company name</span>
                <input
                  className="input"
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  autoComplete="organization"
                  maxLength={60}
                  required
                />
              </label>
              <label className="field">
                <span className="field-label mono">What it does</span>
                <input
                  className="input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  maxLength={280}
                  placeholder="One line, like: Saturday basketball for kids"
                />
              </label>
              <div className="field" role="radiogroup" aria-labelledby="tpl-label">
                <span id="tpl-label" className="field-label mono">Start from</span>
                <div className="choice-list">
                  {TEMPLATES.map((t) => (
                    <label key={t.key} className={`choice ${template === t.key ? 'is-on' : ''}`}>
                      <input
                        type="radio"
                        name="template"
                        value={t.key}
                        checked={template === t.key}
                        onChange={() => setTemplate(t.key)}
                      />
                      <span className="choice-dot" aria-hidden="true" />
                      <span className="choice-text">{t.label}</span>
                    </label>
                  ))}
                </div>
                {sample && (
                  <span className="field-hint">
                    The sample comes with invented applicants and its own red lines. The folder can stay empty.
                  </span>
                )}
              </div>
            </fieldset>
          </div>

          <div className="setup-col">
            <fieldset className="setup-group">
              <legend className="setup-legend mono">What agents may do</legend>
              <label className="field">
                <span className="field-label mono">Folder agents may read</span>
                <input
                  ref={folderRef}
                  className={`input input-path ${folderError ? 'is-bad' : ''}`}
                  value={folder}
                  onChange={(e) => {
                    setFolder(e.target.value);
                    if (folderError) setFolderError('');
                  }}
                  placeholder={'C:\\Clubs\\Downtown Hoops'}
                  spellCheck={false}
                  autoComplete="off"
                  aria-invalid={folderError ? 'true' : undefined}
                  aria-describedby="folder-hint"
                />
                {folderError ? (
                  <span id="folder-hint" className="field-error" role="alert">{folderError}</span>
                ) : (
                  <span id="folder-hint" className="field-hint">Optional. Leave empty to use Nightshift's own workspace folder.</span>
                )}
              </label>

              {sample ? (
                <div className="field">
                  <span className="field-label mono">Red lines</span>
                  <p className="field-hint">The sample uses its own red lines. You can edit them later on the brief card.</p>
                </div>
              ) : (
                <label className="field">
                  <span className="field-label mono">Red lines, one per line</span>
                  <textarea
                    className="input setup-lines"
                    rows={5}
                    value={redLines}
                    onChange={(e) => setRedLines(e.target.value)}
                    spellCheck
                    aria-describedby={linesProblem || !kidsAdded ? 'lines-hint' : undefined}
                  />
                  {linesProblem ? (
                    <span id="lines-hint" className="field-error" role="alert">{linesProblem}</span>
                  ) : kidsAdded ? null : (
                    <span id="lines-hint" className="field-hint kids-hint">
                      Working with kids? Add: Never contact a parent or a player. No child's personal details in drafts.
                    </span>
                  )}
                </label>
              )}
              {!sample && (
                <div className="kids-row">
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={() => setRedLines((cur) => withKidLines(cur))}
                    disabled={kidsAdded}
                  >
                    {kidsAdded ? 'Kid lines added' : 'Add the two kid lines'}
                  </button>
                </div>
              )}

              <div className="field">
                <label className="switch-row">
                  <input
                    type="checkbox"
                    className="switch-input"
                    role="switch"
                    checked={webSearch}
                    onChange={(e) => setWebSearch(e.target.checked)}
                    aria-describedby="web-hint"
                  />
                  <span className="switch" aria-hidden="true" />
                  <span className="field-label mono switch-label">Web search</span>
                  <span className={`switch-state mono ${webSearch ? 'is-on' : ''}`}>{webSearch ? 'On' : 'Off'}</span>
                </label>
                <span id="web-hint" className="field-hint">
                  Searches send words to a search engine. Leave off if your work involves private people or children.
                </span>
              </div>
            </fieldset>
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
