// Gmail and Drive (Phase 1.7): starting Google's sign-in, and what the page says when the browser
// comes back from it. The server holds the connection; the browser only ever sees the account email.
import { api } from './api.js';

/** Asks the server for Google's sign-in address and goes there. Throws with plain words on a refusal. */
export async function startGoogleSignIn() {
  const r = await api.googleStart();
  const url = typeof r?.url === 'string' ? r.url : '';
  if (!/^https?:\/\//i.test(url)) throw new Error('Could not start the Google sign-in. Try again in a moment.');
  window.location.assign(url);
}

// /?google=<reason> after Google sends the browser back (server/flow/google.js CALLBACK_REASONS).
const BACK = {
  connected: { ok: true, text: 'Google is connected. Draft pages now have Put in Gmail drafts and Save to Drive. Nothing is ever sent.' },
  denied: { ok: false, text: 'The Google sign-in was cancelled. Nothing was connected.' },
  expired: { ok: false, text: 'The Google sign-in took longer than 10 minutes. Press Connect Google to try again.' },
  used: { ok: false, text: 'That Google sign-in was already used. Press Connect Google to start a new one.' },
  invalid: { ok: false, text: 'That Google sign-in is not one Nightshift started. Press Connect Google to start a new one.' },
  scopes: { ok: false, text: 'Google did not give access to both Gmail drafts and Drive, so nothing was connected. Connect again and leave both boxes ticked.' },
  company: { ok: false, text: 'The company that started the Google sign-in is archived or gone, so nothing was connected.' },
  not_configured: { ok: false, text: 'Google is not set up on this computer. See docs/google-setup.md in the Nightshift folder.' },
  failed: { ok: false, text: 'The Google sign-in did not finish. Nothing was connected. Try again in a moment.' },
};

/**
 * Reads ?google= once, takes it out of the address bar, and returns { ok, text } or null.
 */
export function takeGoogleResult() {
  if (typeof window === 'undefined') return null;
  let params;
  try {
    params = new URLSearchParams(window.location.search);
  } catch {
    return null;
  }
  const reason = params.get('google');
  if (!reason) return null;
  params.delete('google');
  const rest = params.toString();
  try {
    window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`);
  } catch {
    /* the note still shows */
  }
  return BACK[reason] || BACK.failed;
}

/** A link from the server that is safe to open: Google's own https addresses only. */
export function googleHref(url) {
  return typeof url === 'string' && /^https:\/\/([a-z0-9-]+\.)*google\.com\//i.test(url) ? url : null;
}
