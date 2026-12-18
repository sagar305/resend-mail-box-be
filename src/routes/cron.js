import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { config } from '../config.js';
import { ApiError } from '../lib/ApiError.js';
import { resumeInterruptedJobs } from '../services/bulkJobs.js';
import { runMailTick } from '../services/mailClient.js';

/*
 * Endpoints for Vercel Cron (see vercel.json). They replace what the long-lived
 * server does with timers: sending held mail once its time comes, pulling new
 * arrivals, and picking bulk sends back up after an instance stopped mid-job.
 *
 * Vercel calls them with `Authorization: Bearer <CRON_SECRET>`. Without the
 * variable they refuse to run at all, rather than being open to anyone.
 */
export const cronRouter = Router();

function sameSecret(given, expected) {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

cronRouter.use((req, _res, next) => {
  if (!config.cronSecret) {
    throw new ApiError(503, 'CRON_SECRET is not set, so cron endpoints are disabled', 'cron_disabled');
  }
  const header = req.get('authorization') ?? '';
  if (!sameSecret(header, `Bearer ${config.cronSecret}`)) {
    throw new ApiError(401, 'Invalid cron secret', 'unauthorized');
  }
  next();
});

const asyncRoute = (handler) => (req, res, next) => handler(req, res, next).catch(next);

// Every minute: restart any bulk send whose runner stopped (time limit reached
// or instance killed), send held mail that is now due, and pull new arrivals
// from the SES inbound bucket. The bulk run continues after this response via
// waitUntil.
cronRouter.get('/resume-bulk', asyncRoute(async (_req, res) => {
  const resumedBulkJobs = await resumeInterruptedJobs();
  const mail = await runMailTick();
  res.json({ ok: true, resumedBulkJobs, mail });
}));
