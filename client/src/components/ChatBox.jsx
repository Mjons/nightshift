import { useEffect, useLayoutEffect, useRef, useState } from 'react';

// The one text box. Its job changes with the stage:
// name -> naming Chief, ask -> answering Chief, chat -> free chat, wait -> disabled.
export default function ChatBox({ mode, chiefName, disabled, waitingText, onSubmit }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ref = useRef(null);

  const isName = mode === 'name';
  const maxLength = isName ? 24 : 2000;
  const blocked = disabled || busy || mode === 'wait';

  const label = isName
    ? 'Name your Chief'
    : mode === 'ask'
      ? `Answer ${chiefName || 'Chief'}`
      : `Message ${chiefName || 'Chief'}`;

  const placeholder = blocked && waitingText
    ? waitingText
    : isName
      ? 'A short name, like Atlas or June'
      : mode === 'ask'
        ? 'Be honest. One or two lines is plenty.'
        : `Ask ${chiefName || 'Chief'} anything about the work`;

  // Grow with the text, up to a few lines.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  // Put the cursor back in the box when it becomes usable again.
  const wasBlocked = useRef(blocked);
  useEffect(() => {
    if (wasBlocked.current && !blocked) ref.current?.focus({ preventScroll: true });
    wasBlocked.current = blocked;
  }, [blocked]);

  async function send() {
    const value = text.trim();
    if (!value || blocked) return;
    setBusy(true);
    setError('');
    try {
      await onSubmit(value);
      setText('');
    } catch (err) {
      setError(err.code === 'busy' ? `${chiefName || 'Chief'} is still on the last one. Try again in a moment.` : err.message);
    } finally {
      setBusy(false);
    }
  }

  function onKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  }

  return (
    <form
      className={`chatbox ${blocked ? 'is-blocked' : ''} chatbox-${mode}`}
      onSubmit={(e) => {
        e.preventDefault();
        send();
      }}
    >
      <label htmlFor="chatbox-input" className="chatbox-label mono">{label}</label>
      <div className="chatbox-row">
        <textarea
          id="chatbox-input"
          ref={ref}
          className="chatbox-input"
          rows={1}
          value={text}
          maxLength={maxLength}
          placeholder={placeholder}
          disabled={blocked}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          autoFocus
          autoComplete="off"
          spellCheck={!isName}
        />
        <button className="btn btn-primary chatbox-send" type="submit" disabled={blocked || !text.trim()}>
          {isName ? 'Name' : 'Send'}
        </button>
      </div>
      <div className="chatbox-foot">
        {error ? (
          <span className="form-error" role="alert">{error}</span>
        ) : (
          <span className="chatbox-hint mono">{isName ? `${text.length} / 24` : 'Enter to send. Shift+Enter for a new line.'}</span>
        )}
      </div>
    </form>
  );
}
