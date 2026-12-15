import { randomUUID } from 'node:crypto';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { config } from '../config.js';
import { getCollections } from '../db.js';
import { ApiError } from '../lib/ApiError.js';
import {
  attachmentKey,
  bodyKey,
  deleteObject,
  getObjectBuffer,
  getObjectText,
  listObjects,
  moveObject,
  putObject,
  signedDownloadUrl,
} from './mailStorage.js';
import {
  cancelInResend,
  rescheduleInResend,
  scheduledViaResend,
  sendThroughResend,
} from './resendScheduler.js';

/*
 * The mail layer, on Amazon SES.
 *
 * SES only puts mail on the wire and drops received mail in S3. It keeps no
 * readable log, holds nothing for later and has no inbox API — all things Resend
 * did. So this module keeps that record itself:
 *
 *   sentMail       one document per outgoing mail: sent, or held for a time
 *   receivedMail   one document per message ingested from S3
 *
 * Bodies and attachments live in S3 (see mailStorage.js). The documents are
 * shaped the way Resend's API answered (`created_at`, `last_event`,
 * `scheduled_at` …) so everything above this file — paging, the Scheduled
 * folder, quota, bulk sends — works unchanged.
 */

const ses = new SESv2Client({ region: config.aws.region });

/*
 * Builds MIME only — nothing is sent through nodemailer. The package's main
 * entry is used on purpose: a deep import (nodemailer/lib/…) resolves through
 * its exports map to a file Vercel's bundler does not trace, which crashed the
 * function at boot with ERR_MODULE_NOT_FOUND.
 */
const mimeBuilder = nodemailer.createTransport({ streamTransport: true, buffer: true });

/* ------------------------------------------------------------------------- */
/* Errors                                                                    */
/* ------------------------------------------------------------------------- */

/**
 * SES errors mapped onto the codes the rest of the app already reacts to. The
 * bulk sender backs off on `rate_limit_exceeded` and stops on
 * `daily_quota_exceeded`, exactly as it did with Resend.
 */
function toApiError(error) {
  if (error instanceof ApiError) return error;
  const name = error?.name || error?.Code || 'SESError';
  const message = error?.message || 'SES request failed';

  if (name === 'TooManyRequestsException' || name === 'Throttling' || name === 'ThrottlingException') {
    // SES says "Maximum sending rate exceeded" vs "Daily message quota exceeded"
    // under the same exception name, so the message decides which it is.
    if (/daily|24 ?hour|quota/i.test(message)) return new ApiError(429, message, 'daily_quota_exceeded');
    return new ApiError(429, message, 'rate_limit_exceeded');
  }
  if (name === 'LimitExceededException') return new ApiError(429, message, 'daily_quota_exceeded');
  if (name === 'SendingPausedException' || name === 'AccountSuspendedException') {
    return new ApiError(503, message, 'sending_paused');
  }
  if (name === 'MessageRejected' || name === 'BadRequestException'
    || name === 'MailFromDomainNotVerifiedException') {
    return new ApiError(422, message, 'validation_error');
  }
  if (name === 'NotFoundException') return new ApiError(422, message, 'validation_error');
  return new ApiError(502, `SES: ${message}`, 'application_error');
}

/* ------------------------------------------------------------------------- */
/* Shared helpers                                                            */
/* ------------------------------------------------------------------------- */

function toArray(value) {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

/** Trim an HTML/text body down to a one-line preview for the message list. */
function buildPreview(html, text) {
  const source = text || html || '';
  return source
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function normalizeSent(email) {
  return {
    id: email.id,
    folder: 'sent',
    from: email.from,
    to: toArray(email.to),
    cc: toArray(email.cc),
    bcc: toArray(email.bcc),
    replyTo: toArray(email.reply_to),
    subject: email.subject || '(no subject)',
    createdAt: email.created_at,
    scheduledAt: email.scheduled_at ?? null,
    lastEvent: email.last_event ?? null,
    messageId: email.message_id ?? null,
  };
}

/**
 * An inline part carrying a Content-ID is body content — a signature logo, an
 * embedded screenshot — and is rendered inside the HTML as a data URI. Listing
 * it as a file too would show the same image twice.
 */
function isInlineBodyPart(attachment) {
  return attachment.content_disposition === 'inline' && Boolean(attachment.content_id);
}

function fileAttachments(email) {
  return toArray(email.attachments).filter((attachment) => !isInlineBodyPart(attachment));
}

function normalizeAttachment(attachment) {
  return {
    id: attachment.id ?? null,
    filename: attachment.filename ?? null,
    contentType: attachment.content_type ?? null,
    size: attachment.size ?? null,
  };
}

function normalizeReceived(email) {
  return {
    id: email.id,
    folder: 'inbox',
    from: email.from,
    to: toArray(email.to),
    cc: toArray(email.cc),
    bcc: toArray(email.bcc),
    replyTo: toArray(email.reply_to),
    receivedFor: toArray(email.received_for),
    subject: email.subject || '(no subject)',
    createdAt: email.created_at,
    attachmentCount: fileAttachments(email).length,
    messageId: email.message_id ?? null,
  };
}

/** Bodies live in S3; documents only point at them. */
async function readBodies(email) {
  const [html, text] = await Promise.all([
    email.has_html ? getObjectText(bodyKey(email.id, 'html')) : null,
    email.has_text ? getObjectText(bodyKey(email.id, 'text')) : null,
  ]);
  return { html, text };
}

async function writeBodies(id, html, text) {
  await Promise.all([
    html ? putObject(bodyKey(id, 'html'), html, 'text/html; charset=utf-8') : null,
    text ? putObject(bodyKey(id, 'text'), text, 'text/plain; charset=utf-8') : null,
  ]);
}

async function removeStoredMail(email) {
  await Promise.all([
    email.has_html ? deleteObject(bodyKey(email.id, 'html')) : null,
    email.has_text ? deleteObject(bodyKey(email.id, 'text')) : null,
    ...toArray(email.attachments).map((attachment) => deleteObject(attachment.s3_key)),
  ]);
}

/* ------------------------------------------------------------------------- */
/* The sent log, emulating Resend's cursor pagination                        */
/* ------------------------------------------------------------------------- */

/**
 * Newest first, with `after` reading older mail and `before` newer, exactly as
 * Resend's list did. created_at alone is not unique (a bulk send creates many
 * in one second), so the id breaks ties and the cursor is the pair.
 */
async function listFromCollection(collection, { limit = 20, before, after } = {}) {
  const cursorId = after || before;
  let filter = {};
  let ascending = false;

  if (cursorId) {
    const anchor = await collection.findOne({ _id: cursorId });
    if (!anchor) return { data: [], has_more: false };
    const at = anchor.created_at;
    if (after) {
      filter = { $or: [{ created_at: { $lt: at } }, { created_at: at, _id: { $lt: cursorId } }] };
    } else {
      ascending = true;
      filter = { $or: [{ created_at: { $gt: at } }, { created_at: at, _id: { $gt: cursorId } }] };
    }
  }

  const direction = ascending ? 1 : -1;
  const docs = await collection
    .find(filter)
    .sort({ created_at: direction, _id: direction })
    .limit(limit + 1)
    .toArray();

  const hasMore = docs.length > limit;
  const page = docs.slice(0, limit);
  if (ascending) page.reverse();
  return { data: page, has_more: hasMore };
}

/**
 * Same `{ data, error }` envelope Resend returned, so the paging code and its
 * tests did not have to change.
 */
function unwrap({ data, error }) {
  if (error) {
    throw new ApiError(error.statusCode ?? 502, error.message || 'Mail request failed', error.name);
  }
  return data;
}

async function defaultLister(options) {
  const { sentMail } = getCollections();
  return { data: await listFromCollection(sentMail, options), error: null };
}

/**
 * Whether this mail is still being held for its time rather than having gone.
 * `last_event` is the state machine; the time check covers the instant around
 * the hand-over.
 */
export function isAwaitingSchedule(email, now = Date.now()) {
  if (email.last_event === 'scheduled') return true;
  return Boolean(email.scheduled_at) && email.last_event !== 'sent'
    && email.last_event !== 'delivered' && email.last_event !== 'failed'
    && new Date(email.scheduled_at).getTime() > now;
}

/**
 * The single seam for reading the sent log.
 *
 * Swappable so the paging behaviour — skipping a long run of scheduled mail to
 * fill a page — can be tested without a database.
 */
let mailLister = defaultLister;

export function setMailLister(fn) {
  mailLister = fn ?? defaultLister;
}

function listEmails(options) {
  return mailLister(options);
}

export async function listSent({ limit, before, after }, { maxPages = 5 } = {}) {
  /*
   * Pages are filled, not filtered: a morning's dispatch can put a hundred held
   * mails at the top of the log, and a filtered page of twenty would come back
   * empty. So this keeps reading until it has a full page of mail that went.
   */
  const messages = [];
  let cursor = after;
  let startBefore = before;

  for (let page = 0; page < maxPages; page += 1) {
    const options = { limit: 100 };
    if (cursor) options.after = cursor;
    else if (startBefore) options.before = startBefore;

    const result = unwrap(await listEmails(options));
    const emails = result.data || [];
    if (!emails.length) return { messages, hasMore: false };

    for (const email of emails) {
      if (isAwaitingSchedule(email)) continue;
      if (messages.length === limit) return { messages, hasMore: true };
      messages.push(normalizeSent(email));
    }

    if (!result.has_more) return { messages, hasMore: false };
    cursor = emails[emails.length - 1].id;
    startBefore = undefined;
  }

  return { messages, hasMore: true };
}

/** Mail held for later today, soonest first. */
export async function listAwaitingSchedule({ maxPages = 3 } = {}) {
  const held = [];
  let cursor;

  for (let page = 0; page < maxPages; page += 1) {
    const options = { limit: 100 };
    if (cursor) options.after = cursor;

    const result = unwrap(await listEmails(options));
    const emails = result.data || [];
    if (!emails.length) break;

    held.push(...emails.filter((email) => isAwaitingSchedule(email)).map(normalizeSent));

    if (!result.has_more) break;
    cursor = emails[emails.length - 1]?.id;
    if (!cursor) break;
  }

  return held.sort(
    (a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime(),
  );
}

async function findSent(id) {
  const { sentMail } = getCollections();
  const email = await sentMail.findOne({ _id: id });
  if (!email) throw new ApiError(404, 'Email not found', 'not_found');
  return email;
}

export async function getSent(id) {
  const email = await findSent(id);
  const { html, text } = await readBodies(email);
  return {
    ...normalizeSent(email),
    html,
    text,
    preview: buildPreview(html, text),
    attachments: fileAttachments(email).map(normalizeAttachment),
  };
}

/**
 * Counts mail logged since `since` that was sent immediately — anything with a
 * `scheduled_at` is the ledger's to count, by its delivery day. See quota.js.
 */
export async function countImmediateSentSince(since, { maxPages = 5 } = {}) {
  const cutoff = new Date(since).getTime();
  let counted = 0;
  let cursor;

  for (let page = 0; page < maxPages; page += 1) {
    const options = { limit: 100 };
    if (cursor) options.after = cursor;

    const result = unwrap(await listEmails(options));
    const emails = result.data || [];
    if (!emails.length) return { count: counted, complete: true };

    for (const email of emails) {
      if (new Date(email.created_at).getTime() < cutoff) {
        return { count: counted, complete: true };
      }
      if (!email.scheduled_at && email.last_event !== 'failed') counted += 1;
    }

    if (!result.has_more) return { count: counted, complete: true };
    cursor = emails[emails.length - 1]?.id;
    if (!cursor) return { count: counted, complete: true };
  }

  return { count: counted, complete: false };
}

/* ------------------------------------------------------------------------- */
/* Sending                                                                   */
/* ------------------------------------------------------------------------- */

/** Builds the MIME message and hands it to SES. Returns SES's message id. */
async function transmit(email, attachments) {
  const { message: raw } = await mimeBuilder.sendMail({
    from: email.from || config.mailboxAddress,
    to: email.to,
    cc: email.cc?.length ? email.cc : undefined,
    subject: email.subject,
    html: email.html || undefined,
    text: email.text || undefined,
    // Compose and bulk hand over base64 strings; held mail is read back from S3
    // as raw bytes. Either way MIME gets the decoded file.
    attachments: attachments.map(({ filename, content, contentType }) => ({
      filename,
      content: Buffer.isBuffer(content) ? content : Buffer.from(content, 'base64'),
      ...(contentType ? { contentType } : {}),
    })),
  });

  try {
    const result = await ses.send(new SendEmailCommand({
      // Bcc never appears in the headers, so recipients are given explicitly.
      Destination: {
        ToAddresses: email.to,
        ...(email.cc?.length ? { CcAddresses: email.cc } : {}),
        ...(email.bcc?.length ? { BccAddresses: email.bcc } : {}),
      },
      Content: { Raw: { Data: raw } },
      ...(config.aws.configurationSet ? { ConfigurationSetName: config.aws.configurationSet } : {}),
    }));
    return result.MessageId ?? null;
  } catch (error) {
    throw toApiError(error);
  }
}

/** Stores a mail's bodies and files in S3 and returns the document to keep. */
async function recordOutgoing({
  from, to, cc, bcc, subject, html, text, attachments, scheduledAt,
}) {
  const id = randomUUID();
  const stored = [];

  await writeBodies(id, html, text);
  for (const attachment of attachments ?? []) {
    const attachmentId = randomUUID();
    const bytes = Buffer.from(attachment.content, 'base64');
    const key = attachmentKey(id, attachmentId);
    await putObject(key, bytes, attachment.contentType);
    stored.push({
      id: attachmentId,
      filename: attachment.filename,
      content_type: attachment.contentType ?? null,
      size: bytes.length,
      content_disposition: 'attachment',
      content_id: null,
      s3_key: key,
    });
  }

  return {
    _id: id,
    id,
    from: from || config.mailboxAddress,
    to,
    cc: cc ?? [],
    bcc: bcc ?? [],
    reply_to: [],
    subject,
    has_html: Boolean(html),
    has_text: Boolean(text),
    attachments: stored,
    created_at: new Date().toISOString(),
    scheduled_at: scheduledAt ?? null,
    last_event: scheduledAt ? 'scheduled' : 'sending',
    message_id: null,
    provider: 'ses',
    attempts: 0,
    error: null,
  };
}

/**
 * Scheduled mail while SCHEDULED_MAIL_PROVIDER=resend: Resend holds it until its
 * time. It is still recorded in sentMail (provider 'resend'), so it shows in the
 * Scheduled folder and can be cancelled or moved like any other held mail.
 */
async function sendScheduledViaResend(payload, hold) {
  const { sentMail } = getCollections();
  const doc = await recordOutgoing({ ...payload, scheduledAt: hold ? payload.scheduledAt : null });
  doc.provider = 'resend';
  doc.last_event = hold ? 'scheduled' : 'sending';

  try {
    await sentMail.insertOne(doc);
  } catch (error) {
    await removeStoredMail(doc);
    throw error;
  }

  try {
    const resendId = await sendThroughResend({
      ...payload,
      scheduledAt: hold ? payload.scheduledAt : undefined,
    });
    await sentMail.updateOne(
      { _id: doc._id },
      { $set: {
        resend_id: resendId,
        last_event: hold ? 'scheduled' : 'sent',
        ...(hold ? {} : { sent_at: new Date().toISOString() }),
      } },
    );
    return { id: doc.id };
  } catch (error) {
    await sentMail.deleteOne({ _id: doc._id });
    await removeStoredMail(doc);
    throw error;
  }
}

/**
 * Sends now, or holds the mail until `scheduledAt` (SES has no scheduling, so
 * `runMailTick` sends held mail once its time comes).
 *
 * An immediate send is recorded before it goes and removed again if SES refuses
 * it, so Sent never shows mail that did not leave.
 */
async function sendViaSes({
  from, to, cc, bcc, subject, html, text, attachments, scheduledAt, scheduled = false,
}) {
  const { sentMail } = getCollections();
  const hold = scheduledAt && new Date(scheduledAt).getTime() > Date.now();

  // Mail that came from a schedule (the daily hand-over, a scheduled bulk send)
  // goes through Resend while that temporary switch is on — late ones included.
  if (scheduled && scheduledViaResend()) {
    return sendScheduledViaResend({
      from, to, cc, bcc, subject, html, text, attachments, scheduledAt,
    }, hold);
  }
  const doc = await recordOutgoing({
    from, to, cc, bcc, subject, html, text, attachments, scheduledAt: hold ? scheduledAt : null,
  });

  try {
    await sentMail.insertOne(doc);
  } catch (error) {
    await removeStoredMail(doc);
    throw error;
  }

  if (hold) return { id: doc.id };

  try {
    const messageId = await transmit({ from, to, cc, bcc, subject, html, text }, attachments ?? []);
    await sentMail.updateOne(
      { _id: doc._id },
      { $set: { last_event: 'sent', message_id: messageId, sent_at: new Date().toISOString() } },
    );
    return { id: doc.id };
  } catch (error) {
    await sentMail.deleteOne({ _id: doc._id });
    await removeStoredMail(doc);
    throw error;
  }
}

/**
 * The single seam for putting a mail on the wire. Everything that sends goes
 * through here, so tests stand in for SES once.
 */
let mailSender = sendViaSes;

export function setMailSender(fn) {
  mailSender = fn ?? sendViaSes;
}

export function sendMail(payload) {
  return mailSender(payload);
}

/** Cancels a held mail. Fails if it has already gone. */
export async function cancelScheduled(id) {
  const { sentMail } = getCollections();

  const resendHeld = await sentMail.findOne({ _id: id, provider: 'resend', last_event: 'scheduled' });
  if (resendHeld) {
    // Resend first: if it refuses (already sent), the record stays as it is.
    await cancelInResend(resendHeld.resend_id);
    await sentMail.deleteOne({ _id: id });
    await removeStoredMail(resendHeld);
    return;
  }

  const email = await sentMail.findOneAndUpdate(
    { _id: id, last_event: 'scheduled' },
    { $set: { last_event: 'cancelled' } },
  );
  if (!email) throw new ApiError(409, 'This email is no longer scheduled', 'invalid_state');
  await sentMail.deleteOne({ _id: id });
  await removeStoredMail(email);
}

/** Moves a held mail to a new time. */
export async function rescheduleEmail(id, scheduledAt) {
  const { sentMail } = getCollections();
  const resendHeld = await sentMail.findOne({ _id: id, provider: 'resend', last_event: 'scheduled' });
  if (resendHeld) await rescheduleInResend(resendHeld.resend_id, scheduledAt);

  const result = await sentMail.updateOne(
    { _id: id, last_event: 'scheduled' },
    { $set: { scheduled_at: scheduledAt, error: null } },
  );
  if (!result.matchedCount) {
    throw new ApiError(409, 'This email is no longer scheduled', 'invalid_state');
  }
}

const MAX_HELD_ATTEMPTS = 5;
const STALE_CLAIM_MS = 10 * 60_000;

/**
 * Sends held mail whose time has come.
 *
 * Each mail is claimed with a conditional update before it is sent, so two
 * instances (or two cron calls) cannot send it twice. A claim left by an
 * instance that died mid-send is taken back after ten minutes.
 */
export async function sendDueHeldMail({ now = new Date(), max = 50 } = {}) {
  const { sentMail } = getCollections();
  const nowIso = now.toISOString();
  const summary = { sent: 0, failed: 0 };

  await sentMail.updateMany(
    { last_event: 'sending', scheduled_at: { $ne: null },
      claimed_at: { $lt: new Date(now.getTime() - STALE_CLAIM_MS).toISOString() } },
    { $set: { last_event: 'scheduled' } },
  );

  // Mail Resend holds goes out on Resend's side; once its time has passed it is
  // simply marked sent here so it moves from Scheduled to Sent.
  await sentMail.updateMany(
    { provider: 'resend', last_event: 'scheduled', scheduled_at: { $lte: nowIso } },
    { $set: { last_event: 'sent', sent_at: nowIso } },
  );

  for (let index = 0; index < max; index += 1) {
    const email = await sentMail.findOneAndUpdate(
      { last_event: 'scheduled', scheduled_at: { $lte: nowIso }, provider: { $ne: 'resend' } },
      { $set: { last_event: 'sending', claimed_at: nowIso }, $inc: { attempts: 1 } },
      { sort: { scheduled_at: 1 }, returnDocument: 'after' },
    );
    if (!email) break;

    try {
      const { html, text } = await readBodies(email);
      const attachments = [];
      for (const attachment of toArray(email.attachments)) {
        const bytes = await getObjectBuffer(attachment.s3_key);
        if (!bytes) throw new Error(`Attachment ${attachment.filename} is missing from S3`);
        attachments.push({
          filename: attachment.filename,
          content: bytes,
          contentType: attachment.content_type,
        });
      }

      const messageId = await transmit({ ...email, html, text }, attachments);
      await sentMail.updateOne(
        { _id: email._id },
        { $set: { last_event: 'sent', message_id: messageId, sent_at: new Date().toISOString(), error: null } },
      );
      summary.sent += 1;
    } catch (error) {
      // A rate limit or a blip is retried next tick; a mail SES keeps refusing
      // is marked failed rather than retried forever.
      const giveUp = (email.attempts ?? 1) >= MAX_HELD_ATTEMPTS || error?.status === 422;
      await sentMail.updateOne(
        { _id: email._id },
        { $set: { last_event: giveUp ? 'failed' : 'scheduled', error: error.message } },
      );
      summary.failed += 1;
      console.error(`Held mail ${email._id} ${giveUp ? 'failed' : 'will retry'}: ${error.message}`);
      if (error?.code === 'rate_limit_exceeded' || error?.code === 'daily_quota_exceeded') break;
    }
  }

  return summary;
}

/* ------------------------------------------------------------------------- */
/* Receiving                                                                 */
/* ------------------------------------------------------------------------- */

function addressList(field) {
  if (!field) return [];
  const groups = Array.isArray(field) ? field : [field];
  return groups.flatMap((group) => (group.value || []).map((entry) => (
    entry.name ? `${entry.name} <${entry.address}>` : entry.address
  ))).filter(Boolean);
}

/**
 * Turns one raw message from the SES receipt rule into a receivedMail document,
 * then moves the raw file out of the inbound prefix. Idempotent: the id is the
 * S3 object name (SES's own message id), so a retry after a crash upserts the
 * same document instead of duplicating it.
 */
async function ingestObject(object) {
  const { receivedMail } = getCollections();
  const name = object.Key.split('/').pop();
  const id = name.replace(/[^A-Za-z0-9._-]/g, '_');

  const existing = await receivedMail.findOne({ _id: id });
  if (!existing) {
    const raw = await getObjectBuffer(object.Key);
    if (!raw) return false;
    const parsed = await simpleParser(raw);

    const attachments = [];
    for (const part of parsed.attachments || []) {
      const attachmentId = randomUUID();
      const key = attachmentKey(id, attachmentId);
      await putObject(key, part.content, part.contentType);
      attachments.push({
        id: attachmentId,
        filename: part.filename ?? null,
        content_type: part.contentType ?? null,
        size: part.size ?? part.content?.length ?? null,
        content_disposition: part.contentDisposition ?? 'attachment',
        content_id: part.cid ?? null,
        s3_key: key,
      });
    }

    const html = typeof parsed.html === 'string' ? parsed.html : null;
    const text = parsed.text ?? null;
    await writeBodies(id, html, text);

    const doc = {
      _id: id,
      id,
      from: addressList(parsed.from)[0] ?? '',
      to: addressList(parsed.to),
      cc: addressList(parsed.cc),
      bcc: addressList(parsed.bcc),
      reply_to: addressList(parsed.replyTo),
      received_for: addressList(parsed.to),
      subject: parsed.subject ?? '',
      // Arrival time, not the sender's Date header, so the inbox orders by when
      // mail actually landed and a wrong sender clock cannot bury it.
      created_at: (object.LastModified ? new Date(object.LastModified) : new Date()).toISOString(),
      sent_date: parsed.date ? parsed.date.toISOString() : null,
      message_id: parsed.messageId ?? null,
      has_html: Boolean(html),
      has_text: Boolean(text),
      attachments,
      raw_key: `processed/${name}`,
    };

    try {
      await receivedMail.insertOne(doc);
    } catch (error) {
      if (error?.code !== 11000) throw error;
    }
  }

  await moveObject(object.Key, `processed/${name}`);
  return true;
}

let lastSyncAt = 0;
let lastHeldPassAt = 0;
let syncing = null;

/**
 * Pulls newly arrived mail out of S3. Cheap when there is nothing new (one
 * ListObjects call), and throttled so an inbox polled every minute by several
 * tabs does not list the bucket on every request.
 */
export async function syncInbound({ force = false, max = 25 } = {}) {
  if (!force && Date.now() - lastSyncAt < 15_000) return { ingested: 0, skipped: true };
  if (syncing) return syncing;

  syncing = (async () => {
    lastSyncAt = Date.now();
    let ingested = 0;
    const objects = await listObjects(config.aws.inboundPrefix, max);
    for (const object of objects) {
      // SES writes this once when the receipt rule is created, to prove it can
      // reach the bucket. It is not mail: move it aside instead of listing it.
      if (object.Key.endsWith('AMAZON_SES_SETUP_NOTIFICATION')) {
        await moveObject(object.Key, 'processed/AMAZON_SES_SETUP_NOTIFICATION').catch(() => {});
        continue;
      }
      try {
        if (await ingestObject(object)) ingested += 1;
      } catch (error) {
        console.error(`Could not ingest s3://${config.aws.bucket}/${object.Key}: ${error.message}`);
      }
    }
    return { ingested };
  })();

  try {
    return await syncing;
  } finally {
    syncing = null;
  }
}

export async function listReceived(pagination) {
  try {
    await syncInbound();
  } catch (error) {
    // The inbox still shows what is already stored; the next poll tries again.
    console.error(`Inbound sync failed: ${error.message}`);
  }
  // The open inbox polls every minute, which doubles as a tick for held mail
  // where no timer or minute cron runs (Vercel Hobby).
  if (Date.now() - lastHeldPassAt > 30_000) {
    lastHeldPassAt = Date.now();
    sendDueHeldMail({ max: 10 }).catch((error) => {
      console.error(`Held mail pass failed: ${error.message}`);
    });
  }
  const { receivedMail } = getCollections();
  const result = await listFromCollection(receivedMail, pagination);
  return {
    messages: (result.data || []).map(normalizeReceived),
    hasMore: Boolean(result.has_more),
  };
}

/** Swaps cid: references for data URIs so inline images render in the viewer. */
async function inlineCidImages(html, attachments) {
  if (!html) return html;
  let output = html;
  for (const part of attachments.filter(isInlineBodyPart)) {
    const reference = `cid:${part.content_id}`;
    if (!output.includes(reference)) continue;
    const bytes = await getObjectBuffer(part.s3_key);
    if (!bytes) continue;
    const dataUri = `data:${part.content_type || 'application/octet-stream'};base64,${bytes.toString('base64')}`;
    output = output.split(reference).join(dataUri);
  }
  return output;
}

export async function getReceived(id) {
  const { receivedMail } = getCollections();
  const email = await receivedMail.findOne({ _id: id });
  if (!email) throw new ApiError(404, 'Email not found', 'not_found');

  const bodies = await readBodies(email);
  const html = await inlineCidImages(bodies.html, toArray(email.attachments));
  return {
    ...normalizeReceived(email),
    html,
    text: bodies.text,
    preview: buildPreview(html, bodies.text),
    attachments: fileAttachments(email).map(normalizeAttachment),
  };
}

/**
 * Metadata plus a short-lived signed S3 URL. The download routes redirect the
 * browser to it, so file bytes never pass through this API.
 */
export async function getAttachment(folder, emailId, attachmentId) {
  const { receivedMail, sentMail } = getCollections();
  const collection = folder === 'inbox' ? receivedMail : sentMail;
  const email = await collection.findOne({ _id: emailId });
  const attachment = toArray(email?.attachments).find((item) => item.id === attachmentId);
  if (!attachment) throw new ApiError(404, 'Attachment not found', 'not_found');

  const { url, expiresAt } = await signedDownloadUrl(
    attachment.s3_key, attachment.filename, attachment.content_type,
  );
  return {
    id: attachment.id,
    filename: attachment.filename ?? 'attachment',
    contentType: attachment.content_type ?? null,
    size: attachment.size ?? null,
    downloadUrl: url,
    expiresAt,
  };
}

/**
 * The periodic work SES leaves to us: send held mail that is due and pull in
 * new arrivals. Called every minute by the server timer, and by the Vercel
 * cron routes on serverless.
 */
export async function runMailTick() {
  const [held, inbound] = await Promise.allSettled([
    sendDueHeldMail(),
    syncInbound({ force: true }),
  ]);
  return {
    held: held.status === 'fulfilled' ? held.value : { error: held.reason?.message },
    inbound: inbound.status === 'fulfilled' ? inbound.value : { error: inbound.reason?.message },
  };
}
