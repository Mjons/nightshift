// The Express app, without listen(), so tests can mount it on a random port.
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { ROOT } from './env.js';
import { localHostOnly, requireCsrfHeader, loadSession, requireSession } from './auth/middleware.js';
import { authRouter } from './routes/auth.js';
import { readRouter } from './routes/read.js';
import { chiefRouter } from './routes/chief.js';
import { briefsRouter } from './routes/briefs.js';
import { inboxRouter } from './routes/inbox.js';
import { draftsRouter } from './routes/drafts.js';
import { guideRouter } from './routes/guide.js';
import { devRouter } from './routes/dev.js';
import { loadMapRouter } from './routes/loadmap.js';
import { keyringRouter } from './routes/keyring.js';
import { companyRouter } from './routes/company.js';
import { companiesRouter } from './routes/companies.js';
import { claudeRouter } from './routes/claude.js';
import { agentsRouter } from './routes/agents.js';
import { googleRouter, googleCallbackRouter } from './routes/google.js';
import { HttpError, notFound } from './routes/http.js';
import { streamHandler } from './sse.js';

const DIST = path.join(ROOT, 'client', 'dist');

const NOT_BUILT = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Nightshift</title></head>
<body style="background:#0A0F1E;color:#F3F6FF;font-family:system-ui,sans-serif;padding:3rem">
<h1>Nightshift</h1>
<p>The client is not built yet. Run <code>npm run build</code>, then reload this page.</p>
</body></html>`;

// Error messages can carry a connection string (pg includes host and user in some errors).
const scrub = (s) => String(s ?? '').replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, '[url]');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  app.use(localHostOnly);
  app.use(requireCsrfHeader);

  const api = express.Router();
  api.use(express.json({ limit: '100kb' }));
  api.use(loadSession);
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(authRouter());
  api.use(readRouter());
  // Google's redirect back after sign-in: no session cookie arrives with it (SameSite=Strict), so it
  // is found by its single-use state instead (routes/google.js).
  api.use(googleCallbackRouter());
  // Everything below needs a session.
  api.use(requireSession);
  api.get('/stream', streamHandler);
  api.use(chiefRouter());
  api.use(briefsRouter());
  api.use(inboxRouter());
  api.use(draftsRouter());
  api.use(guideRouter());
  api.use(devRouter());
  api.use(loadMapRouter());
  api.use(keyringRouter());
  api.use(companyRouter());
  api.use(companiesRouter());
  api.use(claudeRouter());
  api.use(agentsRouter());
  api.use(googleRouter());
  api.use((req, res, next) => next(notFound('No such endpoint.')));
  app.use('/api', api);

  if (fs.existsSync(path.join(DIST, 'index.html'))) {
    app.use(express.static(DIST, { index: 'index.html' }));
    // SPA fallback: any other GET that is not an API call gets the app shell.
    app.get('/{*splat}', (req, res) => res.sendFile(path.join(DIST, 'index.html')));
  } else {
    app.get('/{*splat}', (req, res) => res.type('html').send(NOT_BUILT));
  }

  // Final error handler: the browser gets a code and plain words, never a stack or internals.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (res.headersSent) return res.end();
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.code, message: err.message });
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'bad_request', message: 'The request body is not valid JSON.' });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'too_large', message: 'The request is too large.' });
    }
    if (err?.status >= 400 && err?.status < 500) {
      return res.status(err.status).json({ error: 'bad_request', message: 'The request was not understood.' });
    }
    console.error(`[server] ${req.method} ${req.path}: ${scrub(err?.message)}`);
    res.status(500).json({ error: 'server_error', message: 'Something went wrong.' });
  });

  return app;
}
