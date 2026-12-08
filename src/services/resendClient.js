import { Resend } from 'resend';
import { config } from '../config.js';
import { ApiError } from '../lib/ApiError.js';

const resend = new Resend(config.resendApiKey);

// Resend returns { data, error } rather than throwing. Map its error names onto
// HTTP statuses so the frontend can react to them.
const STATUS_BY_ERROR_NAME = {
  validation_error: 422,
  invalid_parameter: 422,
  missing_required_field: 422,
  not_found: 404,
  invalid_api_key: 502,
  missing_api_key: 502,
  restricted_api_key: 502,
  rate_limit_exceeded: 429,
  daily_quota_exceeded: 429,
  application_error: 502,
  internal_server_error: 502,
};

function unwrap({ data, error }) {
  if (error) {
    const status = STATUS_BY_ERROR_NAME[error.name] ?? 502;
    throw new ApiError(status, error.message || 'Resend request failed', error.name);
  }
  return data;
}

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
 * embedded screenshot — and we fetch bodies with `html_format: 'data_uri'`, so it
 * is already rendered inside the HTML. Listing it as a file too would show the
 * same image twice and put a paperclip on mail that has no real attachment.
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

/**
 * Resend's cursor pagination takes `before` OR `after`, never both, and rejects
 * the pair being present together — so only ever pass the one we were given.
 */
function paginationOptions({ limit, before, after }) {
  const options = { limit };
  if (after) options.after = after;
  else if (before) options.before = before;
  return options;
}

/**
 * Whether Resend is still holding this mail rather than having sent it.
 *
 * Resend's list returns scheduled mail alongside delivered mail, so without
 * this the Sent folder shows things that have not gone out — which is exactly
 * what Sent is supposed to mean. `last_event` is their own state machine and
 * says `scheduled` until it goes; the time check is a backstop for the moments
 * around the hand-over when the event has not caught up yet.
 */
export function isAwaitingSchedule(email, now = Date.now()) {
  if (email.last_event === 'scheduled') return true;
  return Boolean(email.scheduled_at) && new Date(email.scheduled_at).getTime() > now;
}

/** Mail Resend has actually sent. Anything still waiting its turn is excluded. */
/**
 * The single seam for reading Resend's log.
 *
 * Swappable so the paging behaviour above — skipping a long run of scheduled
 * mail to fill a page — can be tested without reaching Resend. That paging is
 * the part most worth testing and the part hardest to reach otherwise.
 */
let mailLister = (options) => resend.emails.list(options);

export function setMailLister(fn) {
  mailLister = fn ?? ((options) => resend.emails.list(options));
}

function listEmails(options) {
  return mailLister(options);
}

export async function listSent({ limit, before, after }, { maxPages = 5 } = {}) {
  /*
   * Pages are filled, not filtered.
   *
   * Filtering one fetched page and returning what survives looks simpler, but a
   * morning's dispatch puts a hundred scheduled mails at the top of the log —
   * they were all created today — and a page of twenty would come back empty.
   * Sent then looks like it only holds today's mail, with everything older
   * stranded behind pages that render as nothing.
   *
   * So this keeps fetching until it has a full page of mail that was actually
   * sent. The pages it reads are larger than the page it returns, which is the
   * headroom that lets it skip a long run of scheduled mail in one request.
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
      // Full, and there is at least this one left over to come back for.
      if (messages.length === limit) return { messages, hasMore: true };
      messages.push(normalizeSent(email));
    }

    if (!result.has_more) return { messages, hasMore: false };
    cursor = emails[emails.length - 1].id;
    // Only the first fetch can be a backwards one.
    startBefore = undefined;
  }

  // Ran out of pages still looking. Saying there is more is the safe answer:
  // the next request picks up after the last row shown.
  return { messages, hasMore: true };
}



/**
 * Mail Resend is holding for later today.
 *
 * Read from Resend rather than from our own ledger, because Resend is the one
 * that actually has it — which also means a bulk send shows up here without
 * being recorded twice. Soonest first, since that is the order it will go in.
 *
 * Walks a few pages: these were all created by the same morning's dispatch, so
 * they sit together near the top of the log.
 */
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

/**
 * Sent mail carries no attachment metadata on the email object itself — Resend
 * keeps it behind a separate endpoint — so it has to be asked for on the side.
 * A failure there must not take the message with it: the body is what was asked
 * for, and losing the whole view because a file list would not load is worse
 * than showing the mail without it.
 */
async function listSentAttachments(emailId) {
  const { data, error } = await resend.emails.attachments.list({ emailId });
  if (error) {
    console.error(`Could not list attachments for sent email ${emailId}: ${error.message}`);
    return [];
  }
  return (data?.data || [])
    .filter((attachment) => !isInlineBodyPart(attachment))
    .map(normalizeAttachment);
}

export async function getSent(id) {
  const [email, attachments] = await Promise.all([
    resend.emails.get(id).then(unwrap),
    listSentAttachments(id),
  ]);
  return {
    ...normalizeSent(email),
    html: email.html ?? null,
    text: email.text ?? null,
    preview: buildPreview(email.html, email.text),
    attachments,
  };
}

export async function listReceived(pagination) {
  const result = unwrap(await resend.emails.receiving.list(paginationOptions(pagination)));
  return {
    messages: (result.data || []).map(normalizeReceived),
    hasMore: Boolean(result.has_more),
  };
}

export async function getReceived(id) {
  // data_uri keeps inline images renderable without a second attachment fetch.
  const email = unwrap(await resend.emails.receiving.get(id, { html_format: 'data_uri' }));
  return {
    ...normalizeReceived(email),
    html: email.html ?? null,
    text: email.text ?? null,
    preview: buildPreview(email.html, email.text),
    attachments: fileAttachments(email).map(normalizeAttachment),
  };
}

/**
 * Resend keeps attachments behind a short-lived signed URL rather than serving
 * the bytes from the API, so this is metadata plus that URL — see the download
 * routes in routes/mail.js for why it is handed out rather than proxied.
 *
 * Received and sent mail have separate endpoints for it; `folder` picks one.
 */
export async function getAttachment(folder, emailId, attachmentId) {
  const endpoint =
    folder === 'inbox' ? resend.emails.receiving.attachments : resend.emails.attachments;
  const attachment = unwrap(await endpoint.get({ emailId, id: attachmentId }));
  return {
    id: attachment.id,
    filename: attachment.filename ?? 'attachment',
    contentType: attachment.content_type ?? null,
    size: attachment.size ?? null,
    downloadUrl: attachment.download_url,
    expiresAt: attachment.expires_at ?? null,
  };
}

/**
 * Counts mail Resend logged since `since` that was sent immediately — anything
 * carrying a `scheduled_at` is skipped.
 *
 * The exclusion is the important part. Quota is now accounted per DELIVERY day,
 * and Resend's log stamps `created_at` with the moment of the API call, so a mail
 * scheduled on Saturday for Monday appears in Saturday's log. Counting it there
 * would charge it to the wrong day, and counting it at all would double it: the
 * ledger already holds every schedule, keyed by the day it goes out. So the log
 * answers for immediate sends and the ledger answers for scheduled ones, with
 * nothing belonging to both.
 *
 * It stays cheap because the page size matches the plan's daily allowance: at
 * 100/day one call covers the window, and `maxPages` stops this from becoming an
 * unbounded walk if the quota is ever raised well beyond that.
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
        // The list is newest first, so the first email older than the window
        // means every one after it is too.
        return { count: counted, complete: true };
      }
      if (!email.scheduled_at) counted += 1;
    }

    if (!result.has_more) return { count: counted, complete: true };
    cursor = emails[emails.length - 1]?.id;
    if (!cursor) return { count: counted, complete: true };
  }

  // Ran out of pages with the window still open. The caller needs to know this
  // is a floor, not a total, or it will block sends against a number that is low.
  return { count: counted, complete: false };
}

/** Cancels a scheduled email. Terminal — Resend cannot revive a cancelled send. */
export async function cancelScheduled(id) {
  unwrap(await resend.emails.cancel(id));
}

/**
 * Moves a scheduled email to a new time. This is an update rather than a
 * cancel-and-resend because cancelling is irreversible: a failure halfway through
 * a cancel/recreate pair would destroy the mail instead of moving it.
 */
export async function rescheduleEmail(id, scheduledAt) {
  unwrap(await resend.emails.update({ id, scheduledAt }));
}

async function sendViaResend({ to, cc, bcc, subject, html, text, attachments, scheduledAt }) {
  const payload = {
    from: config.mailboxAddress,
    to,
    subject,
    html,
    text,
  };
  if (cc.length) payload.cc = cc;
  if (bcc.length) payload.bcc = bcc;
  // Resend takes ISO 8601 here and treats it as an absolute instant; lib/schedule.js
  // has already rejected anything without an explicit offset.
  if (scheduledAt) payload.scheduledAt = scheduledAt;
  if (attachments?.length) {
    // Rebuilt field by field: our attachments carry validation leftovers Resend
    // has no use for, and `content` must be the bare base64 string.
    payload.attachments = attachments.map(({ filename, content, contentType }) => ({
      filename,
      content,
      ...(contentType ? { contentType } : {}),
    }));
  }

  const result = unwrap(await resend.emails.send(payload));
  return { id: result.id };
}

/**
 * The single seam for putting a mail on the wire.
 *
 * Everything that sends — a plain compose, the daily hand-over, each recipient of
 * a bulk job — goes through here, so a test can stand in for Resend once and
 * exercise the logic around it: pacing, retries, the daily dispatch, slot
 * accounting. That logic is the part worth testing and the part hardest to reach
 * otherwise.
 */
let mailSender = sendViaResend;

export function setMailSender(fn) {
  mailSender = fn ?? sendViaResend;
}

export function sendMail(payload) {
  return mailSender(payload);
}
