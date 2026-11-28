import { useRef, useState } from 'react';
import { DEFAULT_RED_LINES, hasKidLines, linesOf, redLinesProblem, withKidLines } from '../redlines.js';

// The company part of the setup form (CONTRACTS.md C.1, C.4), shared by the first-run Setup
// screen and the New company modal (M.7). High Signal is only a sample template here.
export const TEMPLATES = [
  { key: 'blank', label: 'My company' },
  { key: 'highsignal', label: 'High Signal sample (invented applicants)' },
];

// Holds the fields and says what the server will get. `highsignalTaken` keeps the sample off.
export function useCompanyForm({ highsignalTaken = false, highsignalArchived = false } = {}) {
  const [companyName, setCompanyName] = useState('');
  const [description, setDescription] = useState('');
  const [template, setTemplate] = useState('blank');
  const [folder, setFolder] = useState('');
  const [redLines, setRedLines] = useState(DEFAULT_RED_LINES.join('\n'));
  const [webSearch, setWebSearch] = useState(false);
  const [folderError, setFolderError] = useState('');
  const folderRef = useRef(null);

  // If the sample got taken while this form was open, fall back to a plain company.
  const effectiveTemplate = highsignalTaken && template === 'highsignal' ? 'blank' : template;
  const sample = effectiveTemplate === 'highsignal';
  const lines = linesOf(redLines);
  const linesProblem = sample ? '' : redLinesProblem(lines);
  const kidsAdded = hasKidLines(lines);
  const valid = companyName.trim().length > 0 && !linesProblem;

  function payload() {
    const company = {
      name: companyName.trim(),
      description: description.trim(),
      template: effectiveTemplate,
      workspace_dir: folder.trim(),
      web_search: webSearch,
    };
    // The sample brings its own red lines.
    if (!sample) company.red_lines = lines;
    return company;
  }

  // A folder the server refused goes next to the folder field. Returns true when it was one.
  function takeError(err) {
    if (err?.code !== 'bad_folder') return false;
    setFolderError(err.message);
    folderRef.current?.focus();
    return true;
  }

  return {
    companyName, setCompanyName,
    description, setDescription,
    template: effectiveTemplate, setTemplate,
    folder, setFolder,
    redLines, setRedLines,
    webSearch, setWebSearch,
    folderError, setFolderError, folderRef,
    sample, lines, linesProblem, kidsAdded, valid, highsignalTaken, highsignalArchived,
    payload, takeError,
  };
}

// Name, what it does, and the template. With no `idPrefix` the ids are the first-run ones.
export function CompanyBasics({ form, legend = 'Your company', idPrefix = '', autoFocus = false }) {
  const f = form;
  const tplLabel = `${idPrefix}tpl-label`;
  const tplNote = `${idPrefix}tpl-note`;
  return (
    <fieldset className="setup-group">
      <legend className="setup-legend mono">{legend}</legend>
      <label className="field">
        <span className="field-label mono">Company name</span>
        <input
          className="input"
          value={f.companyName}
          onChange={(e) => f.setCompanyName(e.target.value)}
          autoComplete="organization"
          maxLength={60}
          data-autofocus={autoFocus ? '' : undefined}
          required
        />
      </label>
      <label className="field">
        <span className="field-label mono">What it does</span>
        <input
          className="input"
          value={f.description}
          onChange={(e) => f.setDescription(e.target.value)}
          maxLength={280}
          placeholder="One line, like: Saturday basketball for kids"
        />
      </label>
      <div className="field" role="radiogroup" aria-labelledby={tplLabel}>
        <span id={tplLabel} className="field-label mono">Start from</span>
        <div className="choice-list">
          {TEMPLATES.map((t) => {
            const off = t.key === 'highsignal' && f.highsignalTaken;
            return (
              <label key={t.key} className={`choice ${f.template === t.key ? 'is-on' : ''} ${off ? 'is-off' : ''}`}>
                <input
                  type="radio"
                  name={`${idPrefix}template`}
                  value={t.key}
                  checked={f.template === t.key}
                  disabled={off}
                  aria-describedby={off ? tplNote : undefined}
                  onChange={() => f.setTemplate(t.key)}
                />
                <span className="choice-dot" aria-hidden="true" />
                <span className="choice-text">{t.label}</span>
              </label>
            );
          })}
        </div>
        {f.highsignalTaken && (
          <span id={tplNote} className="field-hint">
            {f.highsignalArchived
              ? 'Your High Signal sample is archived. Restore it from Manage companies; there is only one, because it reads the one sample database.'
              : 'You already have the High Signal sample. There is only one, because it reads the one sample database.'}
          </span>
        )}
        {f.sample && (
          <span className="field-hint">
            The sample comes with invented applicants and its own red lines. The folder can stay empty.
          </span>
        )}
      </div>
    </fieldset>
  );
}

// Folder, red lines (with the kids' lines button) and web search.
export function CompanyAccess({ form, idPrefix = '' }) {
  const f = form;
  const folderHint = `${idPrefix}folder-hint`;
  const linesHint = `${idPrefix}lines-hint`;
  const webHint = `${idPrefix}web-hint`;
  return (
    <fieldset className="setup-group">
      <legend className="setup-legend mono">What agents may do</legend>
      <label className="field">
        <span className="field-label mono">Folder agents may read</span>
        <input
          ref={f.folderRef}
          className={`input input-path ${f.folderError ? 'is-bad' : ''}`}
          value={f.folder}
          onChange={(e) => {
            f.setFolder(e.target.value);
            if (f.folderError) f.setFolderError('');
          }}
          placeholder={'C:\\Clubs\\Downtown Hoops'}
          spellCheck={false}
          autoComplete="off"
          aria-invalid={f.folderError ? 'true' : undefined}
          aria-describedby={folderHint}
        />
        {f.folderError ? (
          <span id={folderHint} className="field-error" role="alert">{f.folderError}</span>
        ) : (
          <span id={folderHint} className="field-hint">Optional. Leave empty to use Nightshift's own workspace folder.</span>
        )}
      </label>

      {f.sample ? (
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
            value={f.redLines}
            onChange={(e) => f.setRedLines(e.target.value)}
            spellCheck
            aria-describedby={f.linesProblem || !f.kidsAdded ? linesHint : undefined}
          />
          {f.linesProblem ? (
            <span id={linesHint} className="field-error" role="alert">{f.linesProblem}</span>
          ) : f.kidsAdded ? null : (
            <span id={linesHint} className="field-hint kids-hint">
              Working with kids? Add: Never contact a parent or a player. No child's personal details in drafts.
            </span>
          )}
        </label>
      )}
      {!f.sample && (
        <div className="kids-row">
          <button
            type="button"
            className="btn btn-secondary btn-small"
            onClick={() => f.setRedLines((cur) => withKidLines(cur))}
            disabled={f.kidsAdded}
          >
            {f.kidsAdded ? 'Kid lines added' : 'Add the two kid lines'}
          </button>
        </div>
      )}

      <div className="field">
        <label className="switch-row">
          <input
            type="checkbox"
            className="switch-input"
            role="switch"
            checked={f.webSearch}
            onChange={(e) => f.setWebSearch(e.target.checked)}
            aria-describedby={webHint}
          />
          <span className="switch" aria-hidden="true" />
          <span className="field-label mono switch-label">Web search</span>
          <span className={`switch-state mono ${f.webSearch ? 'is-on' : ''}`}>{f.webSearch ? 'On' : 'Off'}</span>
        </label>
        <span id={webHint} className="field-hint">
          Searches send words to a search engine. Leave off if your work involves private people or children.
        </span>
      </div>
    </fieldset>
  );
}
