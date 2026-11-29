import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api.js';
import { CompanyAccess, CompanyBasics, useCompanyForm } from './CompanyFields.jsx';
import { startGoogleSignIn } from '../google.js';

// The profile picture menu (CONTRACTS.md M.7): companies, a new one, managing them, signing out.

// The four refusals of M.2 in plain words, used when the server sends no sentence of its own.
const PLAIN = {
  last_company: "This is your only active company, so it can't be archived. Make or restore another one first.",
  highsignal_exists: 'You already have the High Signal sample. There is only one, because it reads the one sample database.',
  too_many: 'You have as many active companies as Nightshift allows. Archive one in Manage companies first.',
  archived: 'That company is archived. Restore it first.',
  not_found: 'That company is not there any more.',
};
export function plainError(err) {
  if (err?.fromServer) return err.message;
  return PLAIN[err?.code] || err?.message || 'Something went wrong.';
}

const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function initialOf(name) {
  const t = String(name || '').trim();
  return t ? Array.from(t)[0].toUpperCase() : '?';
}

function needsLabel(n) {
  return n === 1 ? '1 needs you' : `${n} need you`;
}

// ---------- the avatar and its menu ----------

export default function ProfileMenu({ name, elsewhere = 0, currentId, google = null, onOpen, onSwitched, onChanged, onSignOut }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState(null); // null until the first fetch answers
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [modal, setModal] = useState(null); // 'new' | 'manage' | null
  const btnRef = useRef(null);
  const wrapRef = useRef(null);
  const menuRef = useRef(null);
  const menuId = useId();
  const coLabelId = useId();

  const load = useCallback(async () => {
    try {
      const r = await api.companies();
      setList(Array.isArray(r?.companies) ? r.companies : []);
      setError('');
    } catch (err) {
      setError(err.message);
    }
  }, []);

  function items() {
    return menuRef.current ? Array.from(menuRef.current.querySelectorAll('[role^="menuitem"]:not([disabled])')) : [];
  }
  function focusItem(which) {
    const all = items();
    if (!all.length) return;
    const at = all.indexOf(document.activeElement);
    let i = 0;
    if (which === 'last') i = all.length - 1;
    else if (which === 'next') i = at < 0 ? 0 : (at + 1) % all.length;
    else if (which === 'prev') i = at < 0 ? all.length - 1 : (at - 1 + all.length) % all.length;
    else if (which === 'current') i = Math.max(0, all.findIndex((el) => el.getAttribute('aria-checked') === 'true'));
    all[i].focus();
  }

  const close = useCallback((returnFocus = true) => {
    setOpen(false);
    if (returnFocus) btnRef.current?.focus();
  }, []);

  function openMenu(focus = 'current') {
    setOpen(true);
    setError('');
    onOpen?.();
    load();
    pendingFocus.current = focus;
  }

  // Focus goes into the menu once it is drawn (and again when the list arrives, if nothing moved it).
  const pendingFocus = useRef(null);
  useEffect(() => {
    if (!open) return;
    const want = pendingFocus.current;
    if (!want) return;
    const active = document.activeElement;
    if (active && menuRef.current?.contains(active) && active !== menuRef.current) {
      pendingFocus.current = null;
      return;
    }
    if (list === null && want === 'current') {
      menuRef.current?.focus();
      return;
    }
    pendingFocus.current = null;
    focusItem(want);
  }, [open, list]);

  // Click outside closes; focus stays where the click put it.
  useEffect(() => {
    if (!open) return undefined;
    function onDown(e) {
      if (!wrapRef.current?.contains(e.target)) close(false);
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open, close]);

  function onButtonKey(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      openMenu(e.key === 'ArrowDown' ? 'first' : 'last');
    }
  }

  function onMenuKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusItem('next');
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focusItem('prev');
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusItem('first');
    } else if (e.key === 'End') {
      e.preventDefault();
      focusItem('last');
    } else if (e.key === 'Tab') {
      close(false);
    }
  }

  async function switchTo(c) {
    if (busyId) return;
    if (c.id === currentId) {
      close(true);
      return;
    }
    setBusyId(c.id);
    setError('');
    try {
      await api.switchCompany(c.id);
      close(true);
      await onSwitched?.();
    } catch (err) {
      setError(plainError(err));
      load();
    } finally {
      setBusyId(null);
    }
  }

  function openModal(which) {
    setOpen(false);
    setModal(which);
  }

  const active = (list || []).filter((c) => !c.archived);
  const isCurrent = (c) => (currentId ? c.id === currentId : Boolean(c.current));
  const label = `${name || 'You'}: companies and account${elsewhere > 0 ? `. ${needsLabel(elsewhere)} in your other companies` : ''}`;

  return (
    <div className="profile" ref={wrapRef}>
      <button
        ref={btnRef}
        type="button"
        className={`avatar ${open ? 'is-open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={label}
        title={elsewhere > 0 ? `${needsLabel(elsewhere)} in your other companies` : name || undefined}
        onClick={() => (open ? close(true) : openMenu('current'))}
        onKeyDown={onButtonKey}
      >
        <span className="avatar-initial" aria-hidden="true">{initialOf(name)}</span>
        {elsewhere > 0 && <span className="avatar-dot" aria-hidden="true" />}
      </button>

      {open && (
        <div className="pm card">
          <p className="pm-owner">
            <span className="pm-owner-label mono">Signed in</span>
            <span className="pm-owner-name">{name || 'You'}</span>
          </p>
          <div id={menuId} ref={menuRef} className="pm-menu" role="menu" aria-label="Companies and account" tabIndex={-1} onKeyDown={onMenuKey}>
            <div role="group" aria-labelledby={coLabelId} className="pm-group">
              <div id={coLabelId} className="pm-label mono">Companies</div>
              {list === null && !error && <div className="pm-wait" role="none">Loading</div>}
              {active.map((c) => {
                const cur = isCurrent(c);
                const n = Number(c.needs_you) || 0;
                return (
                  <button
                    key={c.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={cur}
                    className={`pm-item pm-co ${cur ? 'is-current' : ''}`}
                    disabled={Boolean(busyId) && busyId !== c.id}
                    onClick={() => switchTo(c)}
                    title={c.description || undefined}
                  >
                    <span className="pm-check" aria-hidden="true" />
                    <span className="pm-co-name">{c.name}</span>
                    {busyId === c.id ? (
                      <span className="pm-co-note mono">Switching</span>
                    ) : !cur && n > 0 ? (
                      <span className="pm-count mono" aria-label={needsLabel(n)}>{n}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
            {error && <p className="pm-error" role="alert">{error}</p>}
            <div className="pm-sep" role="separator" />
            <button type="button" role="menuitem" className="pm-item" onClick={() => openModal('new')}>New company</button>
            <button type="button" role="menuitem" className="pm-item" onClick={() => openModal('manage')}>Manage companies</button>
            <div className="pm-sep" role="separator" />
            <button
              type="button"
              role="menuitem"
              className="pm-item pm-out"
              onClick={() => {
                setOpen(false);
                onSignOut?.();
              }}
            >
              Sign out
            </button>
          </div>
        </div>
      )}

      {modal === 'new' && (
        <NewCompanyModal
          returnFocusRef={btnRef}
          onClose={() => setModal(null)}
          onCreated={async () => {
            setModal(null);
            await onSwitched?.();
          }}
        />
      )}
      {modal === 'manage' && (
        <ManageCompanies
          currentId={currentId}
          google={google}
          returnFocusRef={btnRef}
          onClose={() => setModal(null)}
          onSwitched={onSwitched}
          onChanged={onChanged}
        />
      )}
    </div>
  );
}

// ---------- a calm modal: focus in, focus trapped, Escape and the backdrop close it ----------

function Modal({ title, onClose, returnFocusRef, className = '', children, busy = false }) {
  const ref = useRef(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const back = returnFocusRef?.current;
    const el = ref.current;
    // A field marked data-autofocus takes focus; otherwise the dialog itself. (Not React's autoFocus:
    // StrictMode runs this effect twice in dev, and the cleanup in between hands focus back.)
    (el.querySelector('[data-autofocus]') || el).focus();
    return () => {
      const a = document.activeElement;
      if (back && back.isConnected && (!a || a === document.body || !a.isConnected || el.contains(a))) back.focus();
    };
  }, [returnFocusRef]);

  // On the document, not the dialog: a button that disables itself while saving drops focus to
  // the page, and Escape and Tab must still work then.
  useEffect(() => {
    function onKey(e) {
      const el = ref.current;
      if (!el) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        e.preventDefault();
        if (!busyRef.current) closeRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const all = Array.from(el.querySelectorAll(FOCUSABLE)).filter((x) => x.offsetParent !== null);
      if (!all.length) return;
      const first = all[0];
      const last = all[all.length - 1];
      const a = document.activeElement;
      if (!el.contains(a)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && (a === first || a === el)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && a === last) {
        e.preventDefault();
        first.focus();
      }
    }
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, []);

  return createPortal(
    <div
      className="modal-back"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busyRef.current) closeRef.current();
      }}
    >
      <div
        ref={ref}
        className={`modal card ${className}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <header className="modal-head">
          <h2 id={titleId} className="side-title mono">{title}</h2>
          <button type="button" className="btn-link mono" onClick={() => !busyRef.current && closeRef.current()}>Close</button>
        </header>
        {children}
      </div>
    </div>,
    document.body,
  );
}

// ---------- New company ----------

function NewCompanyModal({ onClose, onCreated, returnFocusRef }) {
  const [companies, setCompanies] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const loadList = useCallback(() => {
    api
      .companies()
      .then((r) => setCompanies(Array.isArray(r?.companies) ? r.companies : []))
      .catch(() => setCompanies((c) => c || []));
  }, []);
  useEffect(() => loadList(), [loadList]);

  // Archived ones count too: they would share the one sample database (M.2).
  const hs = (companies || []).find((c) => c.template === 'highsignal');
  const form = useCompanyForm({ highsignalTaken: Boolean(hs), highsignalArchived: Boolean(hs?.archived) });
  const ready = form.valid && !busy;

  async function submit(e) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError('');
    form.setFolderError('');
    try {
      await api.createCompany(form.payload());
      await onCreated();
    } catch (err) {
      if (!form.takeError(err)) setError(plainError(err));
      if (err.code === 'highsignal_exists') loadList();
      setBusy(false);
    }
  }

  return (
    <Modal title="New company" onClose={onClose} returnFocusRef={returnFocusRef} className="modal-wide" busy={busy}>
      <form onSubmit={submit} noValidate>
        <p className="modal-lead">It starts like a fresh Nightshift: you, one Chief, one text box. Your other companies keep going.</p>
        <div className="setup-cols">
          <div className="setup-col">
            <CompanyBasics form={form} legend="The company" idPrefix="nc-" autoFocus />
          </div>
          <div className="setup-col">
            <CompanyAccess form={form} idPrefix="nc-" />
          </div>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="modal-foot">
          <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={!ready}>
            {busy ? 'Making it' : 'Make company'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

// ---------- Manage companies ----------

function ManageCompanies({ currentId, google = null, onClose, onSwitched, onChanged, returnFocusRef }) {
  const [list, setList] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(''); // `${action}:${id}`
  const [confirm, setConfirm] = useState(null); // id waiting for the archive confirm
  const [rowError, setRowError] = useState(null); // { id, text }
  const [status, setStatus] = useState('');
  const bodyRef = useRef(null);
  const keepRef = useRef(null);

  // The archive question takes focus on its safe answer.
  useEffect(() => {
    if (confirm) keepRef.current?.focus();
  }, [confirm]);

  const load = useCallback(async () => {
    try {
      const r = await api.companies();
      setList(Array.isArray(r?.companies) ? r.companies : []);
      setLoadError('');
    } catch (err) {
      setLoadError(err.message);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  // After a row moves (archived, restored), focus would fall to the page. Keep it in the dialog.
  function keepFocus() {
    requestAnimationFrame(() => {
      const a = document.activeElement;
      const dialog = bodyRef.current?.closest('[role="dialog"]');
      if (dialog && (!a || a === document.body || !a.isConnected || !dialog.contains(a))) dialog.focus();
    });
  }

  async function run(key, id, fn, after) {
    if (busy) return;
    setBusy(`${key}:${id}`);
    setRowError(null);
    setStatus('');
    try {
      await fn();
      await after?.();
    } catch (err) {
      setRowError({ id, text: plainError(err) });
    } finally {
      setBusy('');
      await load();
      keepFocus();
    }
  }

  const isCurrent = (c) => (currentId ? c.id === currentId : Boolean(c.current));
  const active = (list || []).filter((c) => !c.archived);
  const archived = (list || []).filter((c) => c.archived);

  function row(c) {
    const cur = isCurrent(c);
    const n = Number(c.needs_you) || 0;
    const err = rowError?.id === c.id ? rowError.text : '';
    const confirming = confirm === c.id;
    return (
      <li key={c.id} className={`mc-row ${cur ? 'is-current' : ''}`}>
        {cur ? (
          <RenameForm key={`${c.id}:${c.name}`} company={c} disabled={Boolean(busy)} onSaved={async () => {
            await onChanged?.();
            await load();
            setStatus('Name saved.');
          }} />
        ) : (
          <div className="mc-main">
            <span className="mc-name">{c.name}</span>
            {n > 0 && <span className="pm-count mono" aria-label={needsLabel(n)}>{n}</span>}
            {c.template === 'highsignal' && <span className="mc-tag mono">Sample</span>}
          </div>
        )}
        {confirming ? (
          <div className="mc-confirm" role="group" aria-label={`Archive ${c.name}?`}>
            <p className="mc-confirm-text">{c.name} stops and hides. Nothing is deleted. You can restore it.</p>
            <div className="mc-actions">
              <button
                type="button"
                className="btn btn-secondary btn-small"
                disabled={Boolean(busy)}
                onClick={() =>
                  run('archive', c.id, () => api.archiveCompany(c.id), async () => {
                    setConfirm(null);
                    // Archiving the current company moves the session (M.2), so everything reloads.
                    if (cur) await onSwitched?.();
                    else await onChanged?.();
                    setStatus(`${c.name} is archived.`);
                  })
                }
              >
                {busy === `archive:${c.id}` ? 'Archiving' : 'Archive'}
              </button>
              <button type="button" className="btn-link mono" ref={keepRef} onClick={() => setConfirm(null)} disabled={Boolean(busy)}>
                Keep it
              </button>
            </div>
          </div>
        ) : (
          <div className="mc-actions">
            {cur ? (
              <span className="mc-tag mono is-current">Current</span>
            ) : (
              <button
                type="button"
                className="btn-link mono"
                disabled={Boolean(busy)}
                onClick={() => run('switch', c.id, () => api.switchCompany(c.id), async () => {
                  await onSwitched?.();
                  setStatus(`Now in ${c.name}. You can rename it here.`);
                })}
              >
                {busy === `switch:${c.id}` ? 'Switching' : 'Switch to edit'}
              </button>
            )}
            <button
              type="button"
              className="btn-link mono mc-archive"
              disabled={Boolean(busy)}
              onClick={() => {
                setRowError(null);
                setConfirm(c.id);
              }}
            >
              Archive
            </button>
          </div>
        )}
        {cur && !confirming && (
          <WebSearchSwitch key={`${c.id}:${c.web_search}`} company={c} disabled={Boolean(busy)} onSaved={async (on) => {
            await onChanged?.();
            await load();
            setStatus(on ? 'Web search is on. Agents and Chief can search the web.' : 'Web search is off.');
          }} />
        )}
        {cur && !confirming && google && (google.unlocked || google.status !== 'none') && (
          <GoogleRow google={google} disabled={Boolean(busy)} onChanged={async (text) => {
            await onChanged?.();
            setStatus(text);
          }} />
        )}
        {err && <p className="mc-error" role="alert">{err}</p>}
      </li>
    );
  }

  return (
    <Modal title="Manage companies" onClose={onClose} returnFocusRef={returnFocusRef} className="modal-manage">
      <div ref={bodyRef}>
        {list === null && !loadError && <p className="mc-wait">Loading</p>}
        {loadError && (
          <p className="form-error" role="alert">
            {loadError}{' '}
            <button type="button" className="btn-link" onClick={load}>Try again</button>
          </p>
        )}
        {active.length > 0 && <ul className="mc-list">{active.map(row)}</ul>}
        {archived.length > 0 && (
          <>
            <div className="mc-sep mono">Archived</div>
            <ul className="mc-list is-archived">
              {archived.map((c) => {
                const err = rowError?.id === c.id ? rowError.text : '';
                return (
                  <li key={c.id} className="mc-row">
                    <div className="mc-main">
                      <span className="mc-name">{c.name}</span>
                      {c.template === 'highsignal' && <span className="mc-tag mono">Sample</span>}
                    </div>
                    <div className="mc-actions">
                      <button
                        type="button"
                        className="btn-link mono"
                        disabled={Boolean(busy)}
                        onClick={() => run('restore', c.id, () => api.restoreCompany(c.id), async () => {
                          await onChanged?.();
                          setStatus(`${c.name} is back.`);
                        })}
                      >
                        {busy === `restore:${c.id}` ? 'Restoring' : 'Restore'}
                      </button>
                    </div>
                    {err && <p className="mc-error" role="alert">{err}</p>}
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <p className="mc-status" role="status">{status}</p>
      </div>
    </Modal>
  );
}

// Web search for the current company (PATCH /api/company { web_search }). Saves on change.
function WebSearchSwitch({ company, disabled, onSaved }) {
  const [on, setOn] = useState(company.web_search === true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const hint = useId();

  async function change(e) {
    const next = e.target.checked;
    if (saving) return;
    setOn(next);
    setSaving(true);
    setError('');
    try {
      await api.patchCompany({ web_search: next });
      await onSaved(next);
    } catch (err) {
      setOn(!next);
      setError(plainError(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mc-web">
      <label className="switch-row">
        <input
          type="checkbox"
          className="switch-input"
          role="switch"
          checked={on}
          onChange={change}
          disabled={disabled || saving}
          aria-describedby={hint}
        />
        <span className="switch" aria-hidden="true" />
        <span className="field-label mono switch-label">Web search</span>
        <span className={`switch-state mono ${on ? 'is-on' : ''}`}>{saving ? 'Saving' : on ? 'On' : 'Off'}</span>
      </label>
      <span id={hint} className="field-hint">
        Lets agents and Chief search the web. Searches send words to a search engine. Leave off if your work involves private people or children.
      </span>
      {error && <p className="mc-error" role="alert">{error}</p>}
    </div>
  );
}

// Gmail and Drive for the current company: Connect, Reconnect, Disconnect. Disconnect asks first,
// in the page. Only shown once the piece is open (or a connection was made before).
function GoogleRow({ google, disabled, onChanged }) {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const keepRef = useRef(null);
  const hint = useId();

  useEffect(() => {
    if (confirm) keepRef.current?.focus();
  }, [confirm]);

  async function connect() {
    if (busy) return;
    setBusy('connect');
    setError('');
    try {
      await startGoogleSignIn();
    } catch (err) {
      setError(plainError(err));
      setBusy('');
    }
  }

  async function disconnect() {
    if (busy) return;
    setBusy('disconnect');
    setError('');
    try {
      await api.googleDisconnect();
      setConfirm(false);
      await onChanged('Google is disconnected. Nightshift forgot the sign-in and asked Google to cancel it.');
    } catch (err) {
      setError(plainError(err));
    } finally {
      setBusy('');
    }
  }

  const connected = google.status === 'connected';
  const reconnect = google.status === 'needs_reconnect';
  const line = connected
    ? `Google: ${google.account_email}`
    : reconnect
      ? `Google asks you to sign in again${google.account_email ? ` (${google.account_email})` : ''}.`
      : 'Google: not connected';

  return (
    <div className="mc-web mc-google">
      <div className="mc-google-row">
        <span className="field-label mono mc-google-line" id={hint}>{line}</span>
        {!confirm && (
          <div className="mc-actions">
            {(reconnect || !connected) && (
              <button type="button" className="btn-link mono" disabled={disabled || Boolean(busy)} onClick={connect} aria-describedby={hint}>
                {busy === 'connect' ? 'Opening Google' : reconnect ? 'Reconnect Google' : 'Connect Google'}
              </button>
            )}
            {(connected || reconnect) && (
              <button type="button" className="btn-link mono mc-archive" disabled={disabled || Boolean(busy)} onClick={() => { setError(''); setConfirm(true); }}>
                Disconnect
              </button>
            )}
          </div>
        )}
      </div>
      {confirm ? (
        <div className="mc-confirm" role="group" aria-label="Disconnect Google?">
          <p className="mc-confirm-text">
            Disconnect Google? Nightshift forgets the sign-in and asks Google to cancel it. Drafts and docs already in Gmail or Drive stay there.
          </p>
          <div className="mc-actions">
            <button type="button" className="btn btn-secondary btn-small" disabled={Boolean(busy)} onClick={disconnect}>
              {busy === 'disconnect' ? 'Disconnecting' : 'Disconnect'}
            </button>
            <button type="button" className="btn-link mono" ref={keepRef} disabled={Boolean(busy)} onClick={() => setConfirm(false)}>
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <span className="field-hint">
          Put in Gmail drafts and Save to Drive on draft pages. Nothing is ever sent. Applicant pages never go to Google.
        </span>
      )}
      {error && <p className="mc-error" role="alert">{error}</p>}
    </div>
  );
}

function RenameForm({ company, disabled, onSaved }) {
  const [value, setValue] = useState(company.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const id = useId();
  const name = value.trim();
  const changed = name !== company.name;
  const ok = name.length >= 1 && name.length <= 60;

  async function save(e) {
    e.preventDefault();
    if (!changed || !ok || saving) return;
    setSaving(true);
    setError('');
    try {
      await api.patchCompany({ name });
      await onSaved();
    } catch (err) {
      setError(plainError(err));
      setSaving(false);
    }
  }

  return (
    <form className="mc-rename" onSubmit={save} noValidate>
      <label htmlFor={id} className="sr-only">Name of the current company</label>
      <input
        id={id}
        className="input mc-input"
        value={value}
        maxLength={60}
        onChange={(e) => setValue(e.target.value)}
        disabled={disabled || saving}
        aria-invalid={!ok ? 'true' : undefined}
      />
      {changed && (
        <button type="submit" className="btn btn-secondary btn-small" disabled={!ok || saving || disabled}>
          {saving ? 'Saving' : 'Save name'}
        </button>
      )}
      {!ok && <p className="mc-error" role="alert">Give it a name of 1 to 60 characters.</p>}
      {error && <p className="mc-error" role="alert">{error}</p>}
    </form>
  );
}
