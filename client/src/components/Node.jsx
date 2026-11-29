import { forwardRef, useId } from 'react';

// Shapes carry meaning: circle = person, rounded square = agent, moon = Chief.

export function Moon({ size = 64, dim = false, className = '' }) {
  const id = useId().replace(/:/g, '');
  return (
    <svg
      className={`moon ${dim ? 'is-dim' : ''} ${className}`}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <mask id={`m${id}`}>
          <rect width="64" height="64" fill="#fff" />
          <circle cx="43" cy="23" r="21" fill="#000" />
        </mask>
        <radialGradient id={`g${id}`} cx="35%" cy="65%" r="70%">
          <stop offset="0%" stopColor="#FFD08A" />
          <stop offset="100%" stopColor="#FFB648" />
        </radialGradient>
      </defs>
      <circle cx="32" cy="32" r="26" fill={`url(#g${id})`} mask={`url(#m${id})`} />
    </svg>
  );
}

export function PersonDot({ size = 56, className = '' }) {
  return (
    <svg className={`person ${className}`} width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <circle cx="32" cy="32" r="26" fill="#7FB4FF" />
      <circle cx="32" cy="32" r="26" fill="none" stroke="#CFE2FF" strokeOpacity="0.5" strokeWidth="1.5" />
    </svg>
  );
}

export function AgentSquare({ size = 12, className = '' }) {
  return (
    <svg className={`agent ${className}`} width={size} height={size} viewBox="0 0 12 12" aria-hidden="true" focusable="false">
      <rect x="1" y="1" width="10" height="10" rx="3" fill="#4FDBC9" />
    </svg>
  );
}

// A node on the map. `kind` decides the shape and colour.
// With `onOpen` the node is one button (Chief's moon and name open its settings).
export const Node = forwardRef(function Node({ kind, label, name, dim, status, pulseKey, onOpen, open }, ref) {
  const inner = (
    <>
      <div className="node-shape">
        {kind === 'chief' && status === 'drafting' && <span className="orbit" aria-hidden="true" />}
        {pulseKey ? <span key={pulseKey} className="land-pulse" aria-hidden="true" /> : null}
        {kind === 'chief' ? <Moon size={76} dim={dim} /> : <PersonDot size={60} />}
      </div>
      <div className="node-label mono">{label}</div>
      <div className={`node-name ${name ? '' : 'is-empty'}`}>{name || 'Unnamed'}</div>
    </>
  );
  return (
    <div className={`node node-${kind} ${dim ? 'is-dim' : ''} ${open ? 'is-open' : ''}`} ref={ref}>
      {onOpen ? (
        <button type="button" className="node-open" onClick={onOpen} aria-expanded={Boolean(open)} aria-label={`${name || label}: settings`}>
          {inner}
        </button>
      ) : (
        inner
      )}
    </div>
  );
});
