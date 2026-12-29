import express from 'express';
import cookieParser from 'cookie-parser';
import { config } from './config.js';
import { connectDb, describeConnectionError, getDbStatus } from './db.js';
import { requireAuth } from './middleware/auth.js';
import { corsMiddleware } from './middleware/cors.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { runInBackground } from './lib/background.js';
import { authRouter } from './routes/auth.js';
import { cronRouter } from './routes/cron.js';
import { draftsRouter } from './routes/drafts.js';
import { mailRouter } from './routes/mail.js';
import { resumeInterruptedJobs } from './services/bulkJobs.js';

/** Builds the app. Assumes the database is already connected. */
export function createApp() {
  const app = express();

  if (config.trustProxy) {
    // Railway and friends terminate TLS upstream; without this req.protocol and
    // req.ip report the internal hop instead of the client's.
    app.set('trust proxy', 1);
  }

  app.use(corsMiddleware);
  // Sized from the attachment budget (config.jsonBodyLimitBytes) rather than set
  // independently: base64 costs a third on top of every file, and an HTML body
  // with inline images is already well over the 100kb default on its own.
  app.use(express.json({ limit: config.jsonBodyLimitBytes }));
  app.use(cookieParser());

  // Liveness only — "the process is up". This is Railway's healthcheck target,
  // so it must not fail on a database problem: a failing healthcheck makes
  // Railway tear the container down, which is exactly when you need it up to
  // read /api/status. Both are unauthenticated by design.
  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  // Readiness — "is it actually working, and if not, why".
  app.get('/api/status', (_req, res) => {
    const mongo = getDbStatus();
    res.status(mongo.connected ? 200 : 503).json({
      ok: mongo.connected,
      mailboxAddress: config.mailboxAddress,
      mongo,
    });
  });

  app.use('/api/auth', authRouter);
  // Authenticated by CRON_SECRET, not the session cookie.
  app.use('/api/cron', cronRouter);
  app.use('/api/mail', requireAuth, mailRouter);
  app.use('/api/drafts', requireAuth, draftsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}

/*
 * Serverless entry point (Vercel).
 *
 * Vercel's Express preset imports this file and calls its default export once per
 * request; it never runs src/server.js, so nothing would ever dial MongoDB. This
 * handler builds the app on first use and connects lazily. The connection
 * promise is shared, so concurrent requests on a cold instance wait on one dial,
 * and it is dropped once settled — on failure so the next request tries again,
 * and on success so a connection that drops later is dialled afresh rather than
 * the instance awaiting a promise that resolved long ago and serving 503 for the
 * rest of its life.
 *
 * Built lazily so importing this module (server.js, tests) has no side effects.
 *
 * It also checks, at most once a minute per instance, for bulk sends whose runner
 * stopped. The compose screen polls a running job, so while you watch one it
 * keeps moving even without the per-minute cron (which Hobby plans cannot have).
 */
let serverlessApp = null;
let connecting = null;
let lastResumeSweep = 0;
const RESUME_SWEEP_INTERVAL_MS = 60_000;

/**
 * Dials MongoDB if this instance is not already connected, sharing one attempt
 * between concurrent requests.
 *
 * Rejects rather than swallowing. Swallowing meant the handler carried on
 * without a database and the route answered a bare "Database unavailable",
 * hiding the reason — usually Atlas refusing the connection or timing out — at
 * exactly the moment it was needed.
 */
async function ensureDatabase() {
  if (getDbStatus().connected) return;
  // Cleared whichever way it settles, so this is always a live attempt.
  connecting ??= connectDb().finally(() => { connecting = null; });
  await connecting;
}

export default async function handler(req, res) {
  serverlessApp ??= createApp();

  try {
    await ensureDatabase();
  } catch (error) {
    // Answer here rather than letting every route discover it separately, and
    // say what actually went wrong: describeConnectionError turns the driver's
    // topology dump into the one line that names the cause.
    const reason = describeConnectionError(error) ?? error.message;
    console.error(`MongoDB connection failed: ${error.message}`);
    res.status(503).json({
      error: { message: `Database unavailable. ${reason}`, code: 'database_unavailable' },
    });
    return;
  }
  // The cron route already awaits the recovery sweep.
  const isBulkCron = req.url?.split('?')[0].replace(/\/$/, '') === '/api/cron/resume-bulk';
  if (!isBulkCron && getDbStatus().connected && Date.now() - lastResumeSweep > RESUME_SWEEP_INTERVAL_MS) {
    lastResumeSweep = Date.now();
    runInBackground(resumeInterruptedJobs(), 'Bulk resume sweep failed');
  }
  return serverlessApp(req, res);
}
