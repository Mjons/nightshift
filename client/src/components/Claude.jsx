import { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { durationLabel, serverNow, useTick } from '../time.js';

// The Claude connection: a chip in the header and the panel it opens (CONTRACTS.md K.4).
// The sign-in itself lives in Claude Code on this computer. Nightshift never sees a password or token.

const CHIP = {
  connected: { tone: 'ok', word: 'connected' },
  not_signed_in: { tone: 'bad', word: 'not connected' },
  blocked: { tone: 'bad', word: 'blocked' },
  error: { tone: 'warn', word: 'check failed' },
  unknown: { tone: 'idle', word: 'not checked' },
  test_mode: { tone: 'test', word: 'test mode' },
  checking: { tone: 'busy', word: 'checking' },
};

function chipTitle(c) {
  switch (c.state) {
    case 'connected':
      return c.email ? `Signed in as ${c.email}${c.plan ? ` (${c.plan} plan)` : ''}` : 'Signed in to your Claude account';
    case 'not_signed_in':
      return 'Not signed in to your Claude account yet. Agents cannot run.';
    case 'blocked':
      return 'An API key was found and not used. Agents cannot run.';
    case 'error':
      return c.message || 'The last connection check did not finish.';
    case 'test_mode':
      return 'Test mode: fake runs, Claude is not used.';
    case 'checking':
      return 'Checking the Claude connection.';
    default:
      return 'Not checked yet.';
  }
}

export function ClaudeChip({ claude, open, onToggle, chipRef }) {
  const look = CHIP[claude.state] || CHIP.unknown;
  return (
    <button
      ref={chipRef}
      type="button"
      className={`claude-chip mono tone-${look.tone} ${open ? 'is-open' : ''}`}
      title={chipTitle(claude)}
      aria-label={`Claude: ${look.word}. Open Claude connection.`}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls="claude-panel"
      onClick={onToggle}
    >
      <span className="cc-dot" aria-hidden="true" />
      <span className="cc-name">
        Claude<span className="cc-word">: {look.word}</span>
      </span>
    </button>
  );
}

function money(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n)) return null;
  return n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`;
}

function agoLabel(iso) {
  const t = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(t)) return null;
  const ms = serverNow() - t;
  if (ms < 60000) return 'just now';
  return `${durationLabel(ms)} ago`;
}

// An API key style source ("ANTHROPIC_API_KEY") names the thing to remove. Anything else gets a general hint.
function keyName(source) {
  return typeof source === 'string' && /^[A-Z][A-Z0-9_]{2,}$/.test(source) ? source : 'ANTHROPIC_API_KEY';
}

// The line under the buttons after a check finishes.
function resultLine(c, depth) {
  if (c.state === 'connected') {
    if (depth === 'full') {
      const cost = c.cost_usd != null ? money(c.cost_usd) : null;
      return { tone: 'ok', text: cost ? `Claude answered. That used about ${cost} of plan credit.` : 'Claude answered.' };
    }
    return { tone: 'ok', text: c.email ? `Signed in as ${c.email}.` : 'Signed in.' };
  }
  if (c.state === 'not_signed_in') return { tone: 'bad', text: 'Still not signed in. Finish the steps, then check again.' };
  if (c.state === 'blocked') return { tone: 'bad', text: 'Still blocked: the API key is still set.' };
  if (c.state === 'test_mode') return { tone: 'idle', text: 'Test mode is on, so Claude was not asked.' };
  if (c.state === 'error') return { tone: 'bad', text: c.message || 'The check did not finish.' };
  return { tone: 'idle', text: 'No answer yet.' };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function ClaudePanel({ claude, onClose, onChanged, connectInfo, setConnectInfo, returnFocusRef }) {
  const [busy, setBusy] = useState(''); // 'check' | 'connect' | 'test' | ''
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [copied, setCopied] = useState(false);
  const panelRef = useRef(null);
  const cmdRef = useRef(null);
  const alive = useRef(true);
  useTick(30000);

  // Focus moves into the panel on open and back to the chip on close.
  useEffect(() => {
    alive.current = true;
    const back = returnFocusRef?.current;
    panelRef.current?.focus();
    return () => {
      alive.current = false;
      const active = document.activeElement;
      if (back && (!active || active === document.body || panelRef.current?.contains(active) || !active.isConnected)) back.focus();
    };
  }, [returnFocusRef]);

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    }
    function onDown(e) {
      const t = e.target;
      if (panelRef.current?.contains(t) || returnFocusRef?.current?.contains(t)) return;
      onClose();
    }
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown);
    };
  }, [onClose, returnFocusRef]);

  // Signed in: the sign-in steps are done with.
  useEffect(() => {
    if (claude.state === 'connected' && connectInfo) setConnectInfo(null);
  }, [claude.state, connectInfo, setConnectInfo]);

  async function check(depth) {
    setBusy('check');
    setError('');
    setResult(null);
    try {
      let c = null;
      try {
        const r = await api.claudeCheck(depth);
        c = r?.claude || (r?.state ? r : null);
      } catch (err) {
        if (err.code !== 'busy') throw err;
      }
      await onChanged?.();
      // The check runs on the server; wait for it to finish (up to about 45 s).
      for (let i = 0; i < 60 && (!c || c.state === 'checking'); i++) {
        await sleep(i < 10 ? 500 : 1000);
        if (!alive.current) return;
        const s = await api.state();
        c = s.claude || null;
        if (!c) break;
      }
      await onChanged?.();
      if (!alive.current) return;
      if (c && c.state !== 'checking') setResult(resultLine(c, depth));
      else setResult({ tone: 'idle', text: 'The check is taking a while. The header will update when it finishes.' });
    } catch (err) {
      if (alive.current) setError(err.message);
    } finally {
      if (alive.current) setBusy('');
    }
  }

  async function connect() {
    setBusy('connect');
    setError('');
    setResult(null);
    setCopied(false);
    try {
      const r = await api.claudeConnect();
      setConnectInfo({
        opened: Boolean(r?.opened),
        command: typeof r?.command === 'string' ? r.command : '',
        steps: Array.isArray(r?.steps) ? r.steps.filter((s) => typeof s === 'string') : [],
      });
      await onChanged?.();
    } catch (err) {
      if (alive.current) setError(err.message);
    } finally {
      if (alive.current) setBusy('');
    }
  }

  async function setTestMode(on) {
    setBusy('test');
    setError('');
    setResult(null);
    try {
      await api.claudeTestMode(on);
      await onChanged?.();
    } catch (err) {
      if (alive.current) setError(err.message);
    } finally {
      if (alive.current) setBusy('');
    }
  }

  async function copy() {
    const text = connectInfo?.command || '';
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      // Older browsers or no clipboard permission: select the text and use the copy command.
      const el = cmdRef.current;
      if (el) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        try {
          ok = document.execCommand('copy');
        } catch {
          ok = false;
        }
      }
    }
    setCopied(ok ? 'yes' : 'no');
    setTimeout(() => alive.current && setCopied(false), 2500);
  }

  // While a check runs the panel keeps the view it had, with its buttons paused, so nothing jumps.
  const steady = useRef(null);
  if (claude.state !== 'checking') steady.current = claude.state;
  const s = claude.state === 'checking' && steady.current ? steady.current : claude.state;
  const checking = claude.state === 'checking' || busy === 'check';
  const ago = agoLabel(claude.checked_at);
  const locked = Boolean(claude.test_mode_locked);
  const testOn = Boolean(claude.test_mode);

  let status;
  let detail = null;
  let primary = null;
  let extra = null;

  if (s === 'connected') {
    status = 'Connected to your Claude account (the one you chat with).';
    detail = (
      <>
        {claude.email && (
          <p className="cp-account">
            <span className="cp-email">{claude.email}</span>
            {claude.plan && <span className="cp-plan mono">{claude.plan} plan</span>}
          </p>
        )}
        <p className="cp-note">Agents run on your Claude plan, not an API key.</p>
      </>
    );
    primary = { label: checking ? 'Checking' : 'Check connection', onClick: () => check('full') };
    extra = <p className="cp-fine">Sends Claude one tiny message. It costs a fraction of a cent of plan credit.</p>;
  } else if (s === 'not_signed_in') {
    status = "Not connected yet. Agents can't run until Nightshift is signed in to your Claude account (the one you chat with).";
    detail = connectInfo ? null : (
      <p className="cp-note">
        It uses your Claude plan, not an API key. The sign-in happens in Claude Code on this computer, so Nightshift never sees your password.
      </p>
    );
    if (connectInfo) {
      primary = { label: checking ? 'Checking' : 'Check again', onClick: () => check('light') };
    } else {
      primary = { label: busy === 'connect' ? 'Opening' : 'Connect', onClick: connect, disabled: busy === 'connect' };
    }
  } else if (s === 'blocked') {
    status = 'Blocked. Nightshift found an API key on this computer and did not use it, so nothing was billed to it.';
    detail = (
      <div className="cp-todo">
        <p className="cp-todo-title mono">What to do</p>
        <ol className="cp-steps">
          <li>Remove {keyName(claude.source)} from this computer's settings and from the Nightshift .env file.</li>
          <li>If Claude Code is signed in with an Anthropic Console account, open it, type /logout, then /login and choose your Claude account.</li>
          <li>Restart Nightshift.</li>
          <li>Press Check again. Agents will then run on your Claude account (the one you chat with), on your plan.</li>
        </ol>
        <p className="cp-fine">To pay with an API key on purpose instead, that is a setting you turn on yourself (auth.mode in the config).</p>
      </div>
    );
    primary = { label: checking ? 'Checking' : 'Check again', onClick: () => check('light') };
  } else if (s === 'error') {
    status = "Nightshift couldn't finish checking your Claude connection.";
    detail = claude.message ? <p className="cp-message">{claude.message}</p> : null;
    primary = { label: checking ? 'Checking' : 'Check again', onClick: () => check('light') };
  } else if (s === 'test_mode') {
    status = 'Test mode is on. Agents make fake runs and Claude is not used, so nothing touches your plan.';
    detail = locked ? (
      <p className="cp-note">It is set in the .env file (NIGHTSHIFT_SIMULATE=1), so it stays on until that line is removed and Nightshift restarts.</p>
    ) : (
      <p className="cp-note">Turn it off below to run agents on your Claude account (the one you chat with).</p>
    );
  } else if (s === 'checking') {
    status = 'Checking your Claude connection.';
    detail = <p className="cp-note">This takes a few seconds.</p>;
    primary = { label: 'Checking', onClick: () => {}, disabled: true };
  } else {
    status = 'Not checked yet. Nightshift has not asked Claude Code whether this computer is signed in.';
    detail = <p className="cp-note">Agents use your Claude account (the one you chat with), on your Claude plan, not an API key.</p>;
    primary = { label: checking ? 'Checking' : 'Check now', onClick: () => check('light') };
  }

  const showSteps = connectInfo && s !== 'connected' && s !== 'test_mode';
  const stepList =
    connectInfo?.steps?.length > 0 ? (
      <ol className="cp-steps">
        {/* The panel words the first step itself (window opened / paste this line), except when Claude Code was not found. */}
        {(connectInfo.opened || connectInfo.command ? connectInfo.steps.slice(1) : connectInfo.steps).map((step, i) => (
          <li key={i}>{step}</li>
        ))}
      </ol>
    ) : null;
  const commandBox = connectInfo?.command ? (
    <div className="cp-cmd-wrap">
      <div className="cp-cmd">
        <code ref={cmdRef} className="cp-cmd-text">{connectInfo.command}</code>
        <button type="button" className="btn btn-secondary btn-small cp-copy" onClick={copy}>
          {copied === 'yes' ? 'Copied' : 'Copy'}
        </button>
      </div>
      <span className="sr-only" role="status">{copied === 'yes' ? 'Copied' : ''}</span>
      {copied === 'no' && <p className="cp-fine is-bad" role="alert">Could not copy. Select the line and copy it.</p>}
    </div>
  ) : null;
  const statusTone = (CHIP[s] || CHIP.unknown).tone;

  return (
    <div
      id="claude-panel"
      ref={panelRef}
      className="claude-panel card"
      role="dialog"
      aria-modal="false"
      aria-labelledby="claude-panel-title"
      tabIndex={-1}
    >
      <header className="cp-head">
        <h2 id="claude-panel-title" className="side-title mono">Claude</h2>
        <button type="button" className="btn-link mono cp-close" onClick={onClose}>Close</button>
      </header>

      <p className={`cp-status tone-${statusTone}`} role="status">
        <span className="cc-dot" aria-hidden="true" />
        <span>{status}</span>
      </p>
      {detail}

      {showSteps && (
        <div className="cp-connect">
          {connectInfo.opened ? (
            <>
              <p className="cp-lead">A Claude Code window opened on this computer. In it:</p>
              {stepList}
              {connectInfo.command && (
                <>
                  <p className="cp-fine cp-gap">No window? Open a terminal (Command Prompt on Windows), paste this line and press Enter:</p>
                  {commandBox}
                </>
              )}
            </>
          ) : (
            <>
              <p className="cp-lead">
                {connectInfo.command
                  ? 'Open a terminal on this computer (Command Prompt on Windows), paste this line and press Enter:'
                  : 'Open Claude Code on this computer. Then:'}
              </p>
              {connectInfo.command && commandBox}
              {connectInfo.command && connectInfo.steps.length > 0 && <p className="cp-lead cp-gap">Claude Code starts in that window. Then:</p>}
              {stepList}
            </>
          )}
        </div>
      )}

      {(primary || (showSteps && connectInfo.opened)) && (
        <div className="cp-actions">
          {primary && (
            <button type="button" className="btn btn-primary" onClick={primary.onClick} disabled={primary.disabled || Boolean(busy) || checking}>
              {primary.label}
            </button>
          )}
          {showSteps && connectInfo.opened && (
            <button type="button" className="btn-link cp-again" onClick={connect} disabled={Boolean(busy)}>
              Open the window again
            </button>
          )}
        </div>
      )}
      {extra}

      {result && !checking && (
        <p className={`cp-result tone-${result.tone}`} role="status">{result.text}</p>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      {checking ? (
        <p className="cp-ago mono is-busy">
          <span className="cc-dot" aria-hidden="true" /> Checking now
        </p>
      ) : (
        ago && <p className="cp-ago mono">Last checked {ago}</p>
      )}

      <div className="cp-test">
        <label className={`switch-row ${locked ? 'is-locked' : ''}`}>
          <input
            type="checkbox"
            className="switch-input"
            checked={testOn}
            disabled={locked || busy === 'test'}
            onChange={(e) => setTestMode(e.target.checked)}
            aria-describedby="cp-test-hint"
          />
          <span className="switch" aria-hidden="true" />
          <span className="switch-label">Test mode: fake runs, no Claude</span>
          <span className={`switch-state mono ${testOn ? 'is-on' : ''}`}>{testOn ? 'On' : 'Off'}</span>
        </label>
        <p id="cp-test-hint" className="cp-fine">
          {locked ? "Set in .env, so it can't be changed here." : 'Use it to try things out without using your plan.'}
        </p>
      </div>
    </div>
  );
}
