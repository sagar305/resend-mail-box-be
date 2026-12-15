import { Router } from 'express';
import { describeAddresses, resolveFrom } from '../lib/fromAddress.js';
import { config } from '../config.js';
import { ApiError } from '../lib/ApiError.js';
import { attachmentLimits, parseAttachments } from '../lib/attachments.js';
import { parseDayParam, parseScheduledAt, utcDay } from '../lib/schedule.js';
import {
  assertSendable,
  htmlToText,
  normalizeComposePayload,
  parseBulkRecipients,
  parsePagination,
} from '../lib/validation.js';
import {
  createBulkJob,
  getBulkJob,
  listBulkJobs,
  cancelBulkJob,
  cancelBulkRecipient,
  listParkedBulkRecipients,
  rescheduleBulkRecipient,
  retryFailedRecipients,
} from '../services/bulkJobs.js';
import { assertImmediateQuota, dailyQuota, noteImmediateSends } from '../services/quota.js';
import {
  getAttachment,
  getReceived,
  getSent,
  listAwaitingSchedule,
  listReceived,
  listSent,
  sendMail,
} from '../services/mailClient.js';
import { isRead, markRead, markUnread, withReadState } from '../services/readState.js';
import {
  cancelScheduledMail,
  getScheduled,
  listFuture,
  rescheduleMail,
  scheduleMail,
} from '../services/scheduled.js';
import { slotUsage, slotUsageRange } from '../services/slots.js';

export const mailRouter = Router();

const asyncRoute = (handler) => (req, res, next) => handler(req, res, next).catch(next);

mailRouter.get('/inbox', asyncRoute(async (req, res) => {
  const { messages, hasMore } = await listReceived(parsePagination(req.query));
  res.json({ messages: await withReadState(messages), hasMore });
}));

mailRouter.get('/inbox/:id', asyncRoute(async (req, res) => {
  const message = await getReceived(req.params.id);
  // Opening a message marks it read, the same as any mail client.
  await markRead(message.id);
  res.json({ message: { ...message, read: true } });
}));

/**
 * Downloads an attachment. Resend's signed URL is handed to the browser as a
 * redirect rather than streamed through here: it saves this service the bandwidth
 * of every file, and the URL expires on its own. Requesting it is behind the
 * session, so the redirect is only ever issued to a signed-in user.
 *
 * The URL is resolved per request, never baked into the page — it is short-lived,
 * and a link rendered minutes ago would already be dead.
 */
const downloadRoute = (folder) => asyncRoute(async (req, res) => {
  const attachment = await getAttachment(folder, req.params.id, req.params.attachmentId);
  // Nothing may cache a URL that stops working, least of all a shared proxy.
  res.set('Cache-Control', 'no-store, private');
  res.redirect(302, attachment.downloadUrl);
});

mailRouter.get('/inbox/:id/attachments/:attachmentId', downloadRoute('inbox'));
mailRouter.get('/sent/:id/attachments/:attachmentId', downloadRoute('sent'));

mailRouter.patch('/inbox/:id/read', asyncRoute(async (req, res) => {
  const read = req.body?.read !== false;
  if (read) await markRead(req.params.id);
  else await markUnread(req.params.id);
  res.json({ id: req.params.id, read: await isRead(req.params.id) });
}));

mailRouter.get('/sent', asyncRoute(async (req, res) => {
  const { messages, hasMore } = await listSent(parsePagination(req.query));
  res.json({ messages, hasMore });
}));

mailRouter.get('/sent/:id', asyncRoute(async (req, res) => {
  res.json({ message: await getSent(req.params.id) });
}));

/**
 * Everything the compose form needs to stop a send it already knows will fail:
 * the attachment numbers this API enforces, how many scheduled slots a day has
 * left, and how much of that day's Resend allowance is committed.
 *
 * `?day=YYYY-MM-DD` asks about that delivery day rather than today, because a
 * schedule spends its slots on the day it goes out. Without it the picker would
 * quote today's remainder while reserving another day's, and promise slots that
 * are not there.
 *
 * The quota figure is read from cache here. It is the meter, not the gate — the
 * gate re-reads it fresh at the moment mail would actually go out.
 */
mailRouter.get('/limits', asyncRoute(async (req, res) => {
  const day = parseDayParam(req.query.day);
  const [slots, quota] = await Promise.all([slotUsage(day), dailyQuota({ day })]);
  res.json({
    attachments: attachmentLimits(),
    scheduling: {
      ...slots,
      maxHorizonDays: config.scheduling.maxHorizonDays,
    },
    quota,
    bulk: { maxRecipients: config.bulk.maxRecipients },
    addresses: describeAddresses(),
  });
}));

/**
 * Mail Resend already holds and sends today.
 *
 * Read from Resend, which is the thing actually holding it. That makes a bulk
 * send visible here too, without recording it a second time. Settled on the way
 * past: Resend never tells us a scheduled mail went out, so anything past its
 * time is retired from the ledger here.
 */
mailRouter.get('/scheduled', asyncRoute(async (_req, res) => {
  res.json({ messages: await listAwaitingSchedule(), hasMore: false });
}));

/**
 * Mail still held here, booked for a later date — plus bulk jobs parked the
 * same way, one row each.
 *
 * The two live in different collections because a job is not fifty mails until
 * it runs, but to someone looking at the folder they are the same thing: work
 * that is scheduled and has not gone yet. Anything the dispatcher tried and
 * could not place carries its reason, and sorts to the top.
 */
mailRouter.get('/future', asyncRoute(async (_req, res) => {
  const [mails, jobs] = await Promise.all([listFuture(), listParkedBulkRecipients()]);
  const messages = [...mails, ...jobs].sort((a, b) => {
    if (a.failed !== b.failed) return a.failed ? -1 : 1;
    return new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime();
  });
  res.json({ messages, hasMore: false });
}));

/**
 * How much of each date in a month is already booked.
 *
 * One query over the day counters rather than a request per date, so the
 * calendar can show a whole month at once and you can see which dates still
 * have room before building a long recipient list for one of them.
 */
mailRouter.get('/calendar', asyncRoute(async (req, res) => {
  const month = String(req.query.month ?? '').trim() || utcDay(new Date()).slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw new ApiError(422, `month must look like YYYY-MM (got "${month}")`, 'validation_error');
  }

  // Day 0 of the next month is the last day of this one, which avoids a table
  // of month lengths and gets February right in a leap year.
  const [year, monthIndex] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, monthIndex, 0)).getUTCDate();
  const from = `${month}-01`;
  const to = `${month}-${String(lastDay).padStart(2, '0')}`;

  const used = await slotUsageRange(from, to);
  const limit = config.scheduling.maxPerDay;

  const days = Array.from({ length: lastDay }, (_unused, index) => {
    const day = `${month}-${String(index + 1).padStart(2, '0')}`;
    const count = used.get(day) ?? 0;
    return { day, used: count, remaining: Math.max(0, limit - count) };
  });

  res.json({
    month,
    limit,
    today: utcDay(new Date()),
    // Past this, Resend will not accept a schedule at all.
    bookableUntil: utcDay(new Date(Date.now() + config.scheduling.maxHorizonDays * 86_400_000)),
    days,
  });
}));

mailRouter.get('/scheduled/:id', asyncRoute(async (req, res) => {
  res.json({ message: await getScheduled(req.params.id) });
}));

mailRouter.delete('/scheduled/:id', asyncRoute(async (req, res) => {
  res.json({ message: await cancelScheduledMail(req.params.id) });
}));

mailRouter.patch('/scheduled/:id', asyncRoute(async (req, res) => {
  const scheduledAt = parseScheduledAt(req.body?.scheduledAt);
  if (!scheduledAt) {
    throw new ApiError(422, 'scheduledAt is required to reschedule', 'validation_error');
  }
  res.json({ message: await rescheduleMail(req.params.id, scheduledAt) });
}));

/*
 * Bulk sends: one separate, personalized mail per recipient.
 *
 * Answers 202 with a job id rather than waiting — sixty recipients take about
 * thirty seconds at Resend's rate limit, which no browser should sit through.
 * Progress is polled from the job endpoints below.
 */
mailRouter.post('/bulk', asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const job = await createBulkJob({
    from: resolveFrom(body.from),
    subject: String(body.subject ?? '').trim(),
    html: String(body.html ?? ''),
    text: body.text ? String(body.text) : htmlToText(String(body.html ?? '')),
    columns: Array.isArray(body.columns) ? body.columns.map((name) => String(name).trim()) : [],
    recipients: parseBulkRecipients(body.recipients),
    attachments: parseAttachments(body.attachments),
    scheduledAt: parseScheduledAt(body.scheduledAt),
  });
  res.status(202).json({ job });
}));

mailRouter.get('/bulk', asyncRoute(async (_req, res) => {
  res.json({ jobs: await listBulkJobs() });
}));

mailRouter.get('/bulk/:id', asyncRoute(async (req, res) => {
  // The recipient rows are what make a partial failure legible, so the detail
  // view always carries them.
  res.json({ job: await getBulkJob(req.params.id, { withRecipients: true }) });
}));

/** Drops a whole parked bulk send, before any of it has reached Resend. */
mailRouter.delete('/bulk/:id', asyncRoute(async (req, res) => {
  res.json(await cancelBulkJob(req.params.id));
}));

/**
 * One recipient of a parked bulk send.
 *
 * Separate from the single-mail routes because this is a row inside a job, not
 * a mail of its own: there is nothing at Resend to cancel yet, and the slot it
 * holds belongs to its own day rather than the job's.
 */
mailRouter.delete('/bulk/:jobId/recipients/:id', asyncRoute(async (req, res) => {
  res.json(await cancelBulkRecipient(req.params.id));
}));

mailRouter.patch('/bulk/:jobId/recipients/:id', asyncRoute(async (req, res) => {
  const scheduledAt = parseScheduledAt(req.body?.scheduledAt);
  if (!scheduledAt) {
    throw new ApiError(422, 'scheduledAt is required to reschedule', 'validation_error');
  }
  res.json(await rescheduleBulkRecipient(req.params.id, scheduledAt));
}));

mailRouter.post('/bulk/:id/retry', asyncRoute(async (req, res) => {
  res.json({ job: await retryFailedRecipients(req.params.id) });
}));

mailRouter.post('/send', asyncRoute(async (req, res) => {
  const body = req.body ?? {};
  const payload = {
    ...normalizeComposePayload(body),
    attachments: parseAttachments(body.attachments),
    scheduledAt: parseScheduledAt(body.scheduledAt),
  };
  assertSendable(payload);

  // A scheduled send spends a slot on its DELIVERY day and is recorded so the
  // Scheduled folder and that day's budget both know about it. An immediate send
  // spends today's allowance, reserve included, and goes straight out.
  if (payload.scheduledAt) {
    const { scheduled, usage } = await scheduleMail(payload);
    res.status(202).json({
      id: scheduled.id,
      scheduledAt: scheduled.scheduledAt,
      // Says which folder it landed in: handed straight to Resend because it
      // goes out today, or held here for a later date.
      handedOver: scheduled.handedOver,
      usage,
    });
    return;
  }

  await assertImmediateQuota(1);
  const { id } = await sendMail(payload);
  noteImmediateSends(1);
  res.status(202).json({ id });
}));
