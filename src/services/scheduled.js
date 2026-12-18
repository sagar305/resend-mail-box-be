import { ApiError } from '../lib/ApiError.js';
import { utcDay } from '../lib/schedule.js';
import { cancelScheduled, getSent, rescheduleEmail, sendMail } from './mailClient.js';
import { releaseSlots, reserveSlots } from './slots.js';

/*
 * Scheduled single mail.
 *
 * A scheduled mail goes straight into the sent log (sentMail) the moment it is
 * booked: its record in MongoDB with `last_event: 'scheduled'`, its body and
 * files in S3. The mail tick sends it through SES once its time comes. There is
 * no waiting stage and no daily hand-over.
 *
 * Quota is still charged to the DELIVERY day, by the slot ledger: a slot is
 * reserved on the day the mail goes out, and the sent-log count of immediate
 * sends skips anything with a scheduled_at. So booking a week of mail on a
 * Saturday spends each weekday's budget, not Saturday's.
 *
 *   scheduled ─(its time passes, mail tick)→ sent
 *       │
 *       └──── cancelled (removed from the sent log and S3)
 */

/**
 * Books a mail for a later time.
 *
 * The slot is claimed before anything is written and given back if the write
 * fails, so a failure cannot leave a day's budget spent on a mail that does not
 * exist.
 */
export async function scheduleMail(payload) {
  const day = utcDay(payload.scheduledAt);
  const usage = await reserveSlots(day, 1);

  try {
    const { id } = await sendMail({
      from: payload.from ?? undefined,
      to: payload.to,
      cc: payload.cc ?? [],
      bcc: payload.bcc ?? [],
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
      attachments: payload.attachments ?? [],
      scheduledAt: payload.scheduledAt,
    });
    return { id, scheduledAt: payload.scheduledAt, usage };
  } catch (error) {
    await releaseSlots(day, 1);
    throw error;
  }
}

/**
 * Cancels a held mail and returns its slot to its delivery day.
 *
 * Works the same for a single mail and for one recipient of a bulk send: each
 * is its own held mail in the sent log, costing one slot on its own day.
 */
export async function cancelScheduledMail(id) {
  const email = await getSent(id);
  await cancelScheduled(id);
  if (email.scheduledAt) await releaseSlots(utcDay(email.scheduledAt), 1);
  return { id, folder: 'scheduled', status: 'cancelled', scheduledAt: email.scheduledAt };
}

/**
 * Moves a held mail to a new time.
 *
 * Crossing midnight UTC moves the slot between two days' budgets, so the new day
 * is claimed before the old one is released — releasing first would let a
 * concurrent compose take the slot we are about to need.
 *
 * Always an update, never a cancel followed by a new send: a cancel is terminal,
 * so a failure between the two halves of that pair would destroy the mail
 * instead of moving it.
 */
export async function rescheduleMail(id, scheduledAt) {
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
  return { id, folder: 'scheduled', status: 'scheduled', scheduledAt };
}
