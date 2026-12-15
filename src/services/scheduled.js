import { randomUUID } from 'node:crypto';
import { getCollections } from '../db.js';
import { ApiError } from '../lib/ApiError.js';
import { utcDay } from '../lib/schedule.js';
import { discardAttachments, loadAttachments, stageAttachments } from './attachmentStore.js';
import { cancelScheduled, getSent, rescheduleEmail, sendMail } from './mailClient.js';
import { releaseSlots, reserveSlots } from './slots.js';

/*
 * Scheduled mail, held here until the day it goes out.
 *
 * Resend is only told about a mail on its delivery day, by the dispatcher that
 * runs at 00:00 UTC. Handing it over at compose time instead would put the API
 * call in whatever quota day you happened to be sitting in — so booking a week of
 * mail on a Saturday would spend Saturday's allowance on mail that leaves on
 * Tuesday. Deferring the call makes the question moot: the call and the delivery
 * are now the same UTC day, whichever of the two Resend bills.
 *
 * So a mail has two lives. While `pending` it exists only here, and cancelling or
 * moving it is free and fully reversible. Once `scheduled` it is Resend's, held by
 * them for the hours until its time, and cancelling is terminal.
 *
 *   pending ─(dispatcher, on the delivery day)→ scheduled ─(its time passes)→ sent
 *      │                                            │
 *      └────────── cancelled ───────────────────────┘
 *
 * A mail whose time passed while undispatched — a restart over midnight — is sent
 * at once and marked late rather than dropped.
 */

/** Statuses a mail can still be acted on from. */
const LIVE = ['pending', 'scheduled'];

function toScheduled(doc) {
  return {
    id: doc._id,
    folder: 'scheduled',
    to: doc.to ?? [],
    cc: doc.cc ?? [],
    bcc: doc.bcc ?? [],
    subject: doc.subject ?? '',
    html: doc.html ?? '',
    text: doc.text ?? '',
    preview: doc.preview ?? '',
    scheduledAt: doc.scheduledAt,
    createdAt: doc.createdAt,
    status: doc.status,
    // Whether Resend has it yet. The UI needs this: a pending mail can be moved
    // freely, a handed-over one cannot be un-cancelled.
    handedOver: Boolean(doc.resendId),
    late: Boolean(doc.late),
    error: doc.error ?? null,
    attachmentCount: doc.attachments?.length ?? 0,
    jobId: doc.jobId ?? null,
  };
}

/** A one-line preview for the message list, matching what sent mail shows. */
function buildPreview(text, html) {
  return String(text || html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

/**
 * Books a mail for a future delivery day.
 *
 * The slot is claimed before anything is written and given back if the write
 * fails, so a failure cannot leave a day's budget spent on a mail that does not
 * exist. Nothing reaches Resend here — see the note at the top of the file.
 */
export async function scheduleMail(payload) {
  const day = utcDay(payload.scheduledAt);
  const usage = await reserveSlots(day, 1);

  const id = randomUUID();
  let staged = [];
  try {
    // The files have to outlive this request by up to thirty days, so they go to
    // GridFS rather than into the document or straight out to Resend.
    staged = await stageAttachments(id, payload.attachments);

    const { scheduled } = getCollections();
    const doc = {
      _id: id,
      day,
      from: payload.from ?? null,
      to: payload.to,
      cc: payload.cc,
      bcc: payload.bcc,
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
      preview: buildPreview(payload.text, payload.html),
      attachments: staged,
      scheduledAt: payload.scheduledAt,
      createdAt: new Date().toISOString(),
      status: 'pending',
      resendId: null,
      jobId: payload.jobId ?? null,
    };
    await scheduled.insertOne(doc);

    /*
     * A mail for today has to go over now, not at the next midnight — today's
     * dispatch has already run, and waiting for the next one would send it a day
     * late. Today is also the right quota day for it, which is the whole reason
     * the hand-over is deferred at all, so there is nothing to gain by waiting.
     */
    if (day === utcDay(new Date())) {
      await handOverToResend(doc);
      return { scheduled: await getScheduled(id), usage };
    }

    return { scheduled: toScheduled(doc), usage };
  } catch (error) {
    await releaseSlots(day, 1);
    await discardAttachments(staged);
    throw error;
  }
}

/**
 * Hands one stored mail to Resend. Called by the dispatcher, never by a route.
 *
 * A mail whose time is still ahead goes over with its `scheduledAt` and Resend
 * holds it. One whose time has already passed — the dispatcher missed midnight —
 * is sent immediately instead, because Resend rejects a schedule in the past and
 * late is better than never.
 */
export async function handOverToResend(doc, { now = new Date() } = {}) {
  const { scheduled } = getCollections();
  const late = new Date(doc.scheduledAt).getTime() <= now.getTime();

  try {
    const attachments = await loadAttachments(doc.attachments);
    const { id: resendId } = await sendMail({
      from: doc.from ?? undefined,
      to: doc.to,
      cc: doc.cc ?? [],
      bcc: doc.bcc ?? [],
      subject: doc.subject,
      html: doc.html,
      text: doc.text,
      attachments,
      scheduledAt: late ? undefined : doc.scheduledAt,
      scheduled: true,
    });

    /*
     * Dropped once Resend has it.
     *
     * This collection holds what has not reached Resend yet; past that point
     * Resend is the record, and the Scheduled folder reads from there. Keeping
     * a copy would mean two places to keep in step, and a table that grows by
     * every mail ever scheduled and is never cleaned up.
     */
    await scheduled.deleteOne({ _id: doc._id });

    /*
     * A late mail went out with no schedule, so Resend logs it as an immediate
     * send and the quota reading counts it there. Its ledger slot is released to
     * keep those two sources from counting the same mail twice — the quota, which
     * is what actually prevents a 429, stays correct either way.
     */
    if (late) await releaseSlots(doc.day, 1);

    await discardAttachments(doc.attachments);
    return { handedOver: true, late };
  } catch (error) {
    // Left for the next sweep rather than failed outright: a rate limit or a
    // blip should not lose a mail that is still hours from its send time.
    await scheduled.updateOne({ _id: doc._id }, { $set: { error: error.message } });
    return { handedOver: false, error };
  }
}

/** Stored mail due to be handed over — anything pending on or before `day`. */
export async function findDueForDispatch(day) {
  const { scheduled } = getCollections();
  /*
   * Today's mail only.
   *
   * A dispatch that runs a little late still sends the day's mail — 00:30
   * instead of 00:00 is the same day, and the mail goes out marked late. But
   * mail from a day that has already gone by is not sent on its own: delivering
   * last week's message without being asked is worse than not delivering it,
   * and it would spend today's quota doing so. Those stay here, marked overdue
   * in the Future folder, to be moved or dropped deliberately.
   */
  return scheduled
    .find({ status: 'pending', day })
    .sort({ scheduledAt: 1 })
    .toArray();
}

/** The Scheduled folder: everything still to go, soonest first. */
export async function listScheduled() {
  const { scheduled } = getCollections();
  const docs = await scheduled
    .find({ status: 'scheduled' })
    .sort({ scheduledAt: 1 })
    .toArray();
  return docs.map(toScheduled);
}

/**
 * Mail still sitting here, booked for a later date.
 *
 * Two kinds share this list. Most are simply waiting for their day. A few are
 * ones the dispatcher tried and could not place — a quota or rate limit at
 * 00:00 UTC leaves them pending with the reason on them — and those are the
 * ones worth noticing, so they are marked and sorted to the top rather than
 * buried among mail that is merely early.
 */
export async function listFuture({ now = Date.now() } = {}) {
  const { scheduled } = getCollections();
  const docs = await scheduled
    .find({ status: 'pending' })
    .sort({ scheduledAt: 1 })
    .toArray();

  const mails = docs.map((doc) => {
    // Its time has gone and it is still here, so nothing is going to send it
    // on its own any more — it needs a new time or to be dropped.
    const overdue = new Date(doc.scheduledAt).getTime() <= now;
    return {
      ...toScheduled(doc),
      overdue,
      // Tried and refused, as opposed to not tried yet.
      failed: Boolean(doc.error) || overdue,
      error: doc.error ?? (overdue ? 'Its time passed without being sent.' : null),
    };
  });

  return [...mails].sort((a, b) => {
    if (a.failed !== b.failed) return a.failed ? -1 : 1;
    return new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime();
  });
}

export async function getScheduled(id) {
  const { scheduled } = getCollections();
  const doc = await scheduled.findOne({ _id: id });
  if (!doc) throw new ApiError(404, 'Scheduled email not found', 'not_found');
  return toScheduled(doc);
}

/**
 * Cancels a scheduled send and returns its slot to the day.
 *
 * Before hand-over there is nothing at Resend, so this is a local change and
 * completely reversible by scheduling again. After hand-over Resend has to be
 * told, and their cancel is terminal. The row is kept either way: a cancelled
 * mail that vanishes leaves no trace of where it went.
 */
export async function cancelScheduledMail(id) {
  const { scheduled } = getCollections();
  // The Scheduled folder lists mail by its Resend id, the Future folder by ours,
  // so a cancel can arrive as either.
  const doc = await scheduled.findOne({ $or: [{ _id: id }, { resendId: id }] });

  if (!doc) {
    /*
     * No ledger row, so this came from a bulk send: its slots were claimed for
     * the job as a whole rather than one per mail. Cancel it at Resend and hand
     * that day back a single slot, which is what this one mail was costing.
     */
    const email = await getSent(id);
    await cancelScheduled(id);
    if (email.scheduledAt) await releaseSlots(utcDay(email.scheduledAt), 1);
    return { id, folder: 'scheduled', status: 'cancelled', scheduledAt: email.scheduledAt };
  }

  if (!LIVE.includes(doc.status)) {
    throw new ApiError(409, `This email is already ${doc.status}`, 'invalid_state');
  }

  if (doc.resendId) await cancelScheduled(doc.resendId);

  // Cancelled mail is not history worth keeping: it never went anywhere, and
  // a row nobody will read is just a table growing.
  await scheduled.deleteOne({ _id: doc._id });
  await releaseSlots(doc.day, 1);
  await discardAttachments(doc.attachments);

  return { id: doc._id, status: 'cancelled', scheduledAt: doc.scheduledAt };
}

/**
 * Moves a scheduled send to a new time.
 *
 * Crossing midnight UTC moves the slot between two days' budgets, so the new day
 * is claimed before the old one is released — releasing first would let a
 * concurrent compose take the slot we are about to need.
 *
 * Once Resend has it this is an update, never a cancel followed by a new send:
 * their cancel is terminal, so a failure between the two halves of that pair
 * would destroy the mail instead of moving it.
 */
export async function rescheduleMail(id, scheduledAt) {
  const { scheduled } = getCollections();
  const doc = await scheduled.findOne({ $or: [{ _id: id }, { resendId: id }] });

  if (!doc) {
    /*
     * No row here, so Resend already has it — either a mail handed over, whose
     * row is dropped at that point, or one recipient of a bulk send. Resend is
     * the record in both cases, so the current time comes from them and the
     * slot moves between the two days that implies.
     */
    const email = await getSent(id);
    if (!email.scheduledAt) {
      throw new ApiError(409, 'This email has already been sent', 'invalid_state');
    }

    const fromDay = utcDay(email.scheduledAt);
    const toDay = utcDay(scheduledAt);
    if (toDay !== fromDay) await reserveSlots(toDay, 1);

    try {
      await rescheduleEmail(id, scheduledAt);
    } catch (error) {
      if (toDay !== fromDay) await releaseSlots(toDay, 1);
      throw error;
    }

    if (toDay !== fromDay) await releaseSlots(fromDay, 1);
    return { id, folder: 'scheduled', status: 'scheduled', scheduledAt, handedOver: true };
  }
  if (!LIVE.includes(doc.status)) {
    throw new ApiError(409, `This email is already ${doc.status}`, 'invalid_state');
  }

  const nextDay = utcDay(scheduledAt);
  const movesDay = nextDay !== doc.day;
  if (movesDay) await reserveSlots(nextDay, 1);

  try {
    if (doc.resendId) await rescheduleEmail(doc.resendId, scheduledAt);
  } catch (error) {
    if (movesDay) await releaseSlots(nextDay, 1);
    throw error;
  }

  if (movesDay) await releaseSlots(doc.day, 1);
  await scheduled.updateOne(
    { _id: doc._id },
    // Moving a handed-over mail back to a future day leaves it with Resend; a
    // pending one stays pending for the dispatcher to pick up on the new day.
    { $set: { scheduledAt, day: nextDay, error: null } },
  );

  return getScheduled(doc._id);
}

