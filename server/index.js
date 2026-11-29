// Starts Nightshift: recover from any crash, then listen on 127.0.0.1 only.
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { createApp } from './app.js';
import { closePools } from './db/pool.js';
import { recover } from './flow/recovery.js';
import { settled } from './flow/background.js';
import { closeStreams } from './sse.js';
import { startTicker, stopTicker } from './guide/ticker.js';
import { startupCheck } from './flow/claude.js';
import { starters } from './starters.js';

const HOST = '127.0.0.1';

export async function start({ port = process.env.PORT || 4747 } = {}) {
  // Read and check config/starters before anything else. A bad starter file stops the start
  // here, with a message that names the file and the field.
  starters();
  await recover();
  const server = http.createServer(createApp());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(port), HOST, resolve);
  });
  const { port: actual } = server.address();
  // The guide engine and daily jobs run on a ticker once the server is up.
  startTicker();
  console.log(`Nightshift is running at http://${HOST}:${actual}`);
  // K.2: is Claude Code signed in? Free, in the background, after listening so it never delays
  // the page; skipped in test mode. Errors are logged inside without secrets.
  startupCheck();
  return server;
}

export async function stop(server) {
  stopTicker();
  closeStreams();
  await new Promise((resolve) => server.close(() => resolve()));
  // Let in-flight writes finish so a run's result is not lost on Ctrl+C. Runs left mid-flight
  // are re-queued by recover() on the next start.
  await Promise.race([settled(), new Promise((r) => setTimeout(r, 5000).unref())]);
  await closePools();
}

export let server = null;

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    server = await start();
  } catch (err) {
    console.error('Nightshift could not start:', String(err?.message || err).replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[url]'));
    process.exit(1);
  }
  let stopping = false;
  const shutdown = async (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received, shutting down.`);
    await stop(server).catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}
