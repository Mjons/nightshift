// /api/stream: tells the page "something changed, refetch". It carries only event kinds,
// never data, so nothing sensitive can leak through it and the client stays the one reader.
import { bus } from './events/log.js';

const DEBOUNCE_MS = 150;
const HEARTBEAT_MS = 25_000;
const open = new Set();

export function streamHandler(req, res) {
  const companyId = req.session.company_id;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');

  // Bursts (a confirm logs a dozen events at once) collapse into one change message.
  let kinds = new Set();
  let timer = null;
  const flush = () => {
    timer = null;
    if (!kinds.size) return;
    res.write(`event: change\ndata: ${JSON.stringify({ kinds: [...kinds] })}\n\n`);
    kinds = new Set();
  };
  const onEvent = (row) => {
    if (row.company_id !== companyId) return;
    kinds.add(row.kind);
    if (!timer) timer = setTimeout(flush, DEBOUNCE_MS);
  };
  // Proxies and browsers drop idle connections; a comment line keeps it open and is ignored by EventSource.
  const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), HEARTBEAT_MS);

  const entry = { res, cleanup: null };
  entry.cleanup = () => {
    bus.off('event', onEvent);
    clearInterval(heartbeat);
    if (timer) clearTimeout(timer);
    open.delete(entry);
  };
  bus.on('event', onEvent);
  open.add(entry);
  req.on('close', entry.cleanup);
}

/** For shutdown: end every open stream so the http server can close. */
export function closeStreams() {
  for (const entry of [...open]) {
    entry.cleanup();
    entry.res.end();
  }
}
