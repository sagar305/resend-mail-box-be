import { Resend } from 'resend';
import { config } from '../config.js';
import { ApiError } from '../lib/ApiError.js';

/*
 * Temporary: scheduled mail through Resend while the SES account is still in
 * the sandbox (where SES only delivers to verified addresses).
 *
 * Turned on with SCHEDULED_MAIL_PROVIDER=resend plus RESEND_API_KEY. Everything
 * else — compose, replies, immediate bulk sends, the inbox — stays on SES.
 * Delete this file and the env vars once SES has production access.
 */

let client = null;

/** Tests stand in for the Resend SDK here. */
export function setResendClient(fake) {
  client = fake;
}

function resend() {
  if (!client) client = new Resend(config.scheduledMail.resendApiKey);
  return client;
}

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
    throw new ApiError(status, `Resend: ${error.message || 'request failed'}`, error.name);
  }
  return data;
}

export function scheduledViaResend() {
  return config.scheduledMail.provider === 'resend';
}

/** Hands a mail to Resend, which holds it until `scheduledAt` (or sends now). */
export async function sendThroughResend({
  from, to, cc, bcc, subject, html, text, attachments, scheduledAt,
}) {
  const payload = { from: from || config.mailboxAddress, to, subject };
  if (html) payload.html = html;
  if (text) payload.text = text;
  if (cc?.length) payload.cc = cc;
  if (bcc?.length) payload.bcc = bcc;
  if (scheduledAt) payload.scheduledAt = scheduledAt;
  if (attachments?.length) {
    payload.attachments = attachments.map(({ filename, content, contentType }) => ({
      filename,
      // Resend wants the bare base64 string.
      content: Buffer.isBuffer(content) ? content.toString('base64') : content,
      ...(contentType ? { contentType } : {}),
    }));
  }
  const result = unwrap(await resend().emails.send(payload));
  return result.id;
}

export async function cancelInResend(resendId) {
  unwrap(await resend().emails.cancel(resendId));
}

export async function rescheduleInResend(resendId, scheduledAt) {
  unwrap(await resend().emails.update({ id: resendId, scheduledAt }));
}
