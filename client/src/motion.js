// Small helpers so things move from where they come from.

export function reducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function delta(el, target) {
  const a = el.getBoundingClientRect();
  const b = target.getBoundingClientRect();
  return {
    dx: b.left + b.width / 2 - (a.left + a.width / 2),
    dy: b.top + b.height / 2 - (a.top + a.height / 2),
  };
}

const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';

// Element grows out of `source` (for example the brief card coming out of Chief).
export function emergeFrom(el, source, duration = 380) {
  if (!el || !source || reducedMotion() || !el.animate) return;
  const { dx, dy } = delta(el, source);
  el.animate(
    [
      { transform: `translate(${dx}px, ${dy}px) scale(0.08)`, opacity: 0 },
      { transform: 'translate(0, 0) scale(1)', opacity: 1 },
    ],
    { duration, easing: EASE },
  );
}

// Element shrinks into `target`. A fixed-position copy does the flying so scroll boxes cannot clip it.
// Resolves when done (immediately with reduced motion).
export function flyInto(el, target, duration = 380) {
  if (!el || !target || reducedMotion() || !el.animate) return Promise.resolve();
  const r = el.getBoundingClientRect();
  const ghost = el.cloneNode(true);
  ghost.setAttribute('aria-hidden', 'true');
  Object.assign(ghost.style, {
    position: 'fixed',
    left: `${r.left}px`,
    top: `${r.top}px`,
    width: `${r.width}px`,
    height: `${r.height}px`,
    margin: '0',
    zIndex: '50',
    pointerEvents: 'none',
    animation: 'none',
    overflow: 'hidden',
  });
  document.body.appendChild(ghost);
  el.style.visibility = 'hidden';
  const { dx, dy } = delta(ghost, target);
  const anim = ghost.animate(
    [
      { transform: 'translate(0, 0) scale(1)', opacity: 1 },
      { transform: `translate(${dx}px, ${dy}px) scale(0.05)`, opacity: 0.15 },
    ],
    { duration, easing: 'cubic-bezier(0.55, 0, 0.75, 0.2)', fill: 'forwards' },
  );
  return anim.finished.catch(() => {}).then(() => {
    ghost.remove();
  });
}
