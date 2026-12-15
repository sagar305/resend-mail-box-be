import { config } from '../config.js';
import { ApiError } from './ApiError.js';

/**
 * Splits "Name <a@x.com>, b@x.com" into its addresses. Commas inside a quoted
 * display name or inside <…> are not separators.
 */
export function splitAddressList(value) {
  const parts = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;
  for (const char of String(value ?? '')) {
    if (char === '"') inQuotes = !inQuotes;
    else if (char === '<' && !inQuotes) inAngle = true;
    else if (char === '>' && !inQuotes) inAngle = false;
    if (char === ',' && !inQuotes && !inAngle) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** The bare, lower-cased address out of "Name <a@x.com>" or "a@x.com". */
export function emailOf(address) {
  const value = String(address ?? '').trim();
  const angle = value.match(/<([^>]+)>/);
  return (angle ? angle[1] : value).trim().toLowerCase();
}

/** "Sagar Bansal" out of "Sagar Bansal <a@x.com>"; null when there is no name. */
export function nameOf(address) {
  const value = String(address ?? '').trim();
  const angle = value.indexOf('<');
  if (angle <= 0) return null;
  return value.slice(0, angle).trim().replace(/^"|"$/g, '') || null;
}

/** The sending addresses as the API hands them to the frontend. */
export function describeAddresses() {
  return config.mailboxAddresses.map((address) => ({
    address,
    email: emailOf(address),
    name: nameOf(address),
  }));
}

/**
 * The configured address a mail goes out from.
 *
 * Empty means the default (the first configured address). Anything else must be
 * one of MAILBOX_ADDRESSES, matched on the bare email so the frontend can send
 * either "support@x.com" or the full "Support <support@x.com>"; the configured
 * form, display name included, is what is used.
 */
export function resolveFrom(value) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return config.mailboxAddress;
  }
  const wanted = emailOf(value);
  const match = config.mailboxAddresses.find((address) => emailOf(address) === wanted);
  if (!match) {
    throw new ApiError(
      422,
      `${wanted} is not one of this mailbox's sending addresses`,
      'validation_error',
    );
  }
  return match;
}
