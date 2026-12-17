import './helpers/env.js';

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { useDatabase } from '../src/db.js';
import { utcDay } from '../src/lib/schedule.js';
import { dispatchDue } from '../src/services/dispatcher.js';
import { getBulkJob } from '../src/services/bulkJobs.js';
import { getScheduled, listFuture } from '../src/services/scheduled.js';
import { setMailSender } from '../src/services/mailClient.js';
import { reserveSlots, slotUsage } from '../src/services/slots.js';
import { createMemoryDb } from './helpers/memoryDb.js';

/*
 * The daily hand-over.
 *
 * Mail is booked into Mongo and only reaches the sent log on the day it goes out, so
 * the properties worth pinning down are: nothing leaves early, everything due
 * leaves, a missed midnight still gets the mail out, and no sweep ever hands the
 * same mail over twice.
 */

const db = createMemoryDb();
const NOW = new Date('2026-10-05T00:00:00.000Z');
const TODAY = utcDay(NOW);
const TOMORROW = '2026-10-06';

let sent;

/** Writes a booked-but-not-handed-over mail, as scheduleMail would have. */
async function seedPending({ id, day, scheduledAt, status = 'pending' }) {
  await db.collection('scheduled').insertOne({
    _id: id,
    day,
    to: [`${id}@example.test`],
    cc: [],
    bcc: [],
    subject: `Subject ${id}`,
    html: `<p>Body ${id}</p>`,
    text: `Body ${id}`,
    preview: `Body ${id}`,
    attachments: [],
    scheduledAt,
    createdAt: '2026-10-01T09:00:00.000Z',
    status,
    resendId: null,
    jobId: null,
  });
}

beforeEach(() => {
  db.reset();
  useDatabase(db);
  sent = [];
  setMailSender(async (payload) => {
    sent.push(payload);
    return { id: `resend-${sent.length}` };
  });
});

describe('dispatchDue', () => {
  it('hands over mail whose delivery day has arrived', async () => {
    await reserveSlots(TODAY, 1);
    await seedPending({ id: 'a', day: TODAY, scheduledAt: '2026-10-05T11:30:00.000Z' });

    const summary = await dispatchDue({ now: NOW });

    assert.equal(summary.handedOver, 1);
    assert.equal(sent.length, 1);
    // Still a schedule in the sent log: it is held until 11:30.
    assert.equal(sent[0].scheduledAt, '2026-10-05T11:30:00.000Z');
    // The sent log owns it now, so this collection no longer keeps a copy.
    assert.equal(await db.collection('scheduled').findOne({ _id: 'a' }), null);
  });

  it('leaves a later day alone', async () => {
    await reserveSlots(TOMORROW, 1);
    await seedPending({ id: 'b', day: TOMORROW, scheduledAt: '2026-10-06T11:30:00.000Z' });

    const summary = await dispatchDue({ now: NOW });

    // The whole point of deferring: tomorrow's mail must not spend today's quota.
    assert.equal(summary.handedOver, 0);
    assert.equal(sent.length, 0);
    assert.equal((await getScheduled('b')).status, 'pending');
  });

  it('sends mail whose time already passed, and marks it late', async () => {
    // What a restart across midnight leaves behind.
    await reserveSlots(TODAY, 1);
    await seedPending({ id: 'c', day: TODAY, scheduledAt: '2026-10-05T11:30:00.000Z' });

    const summary = await dispatchDue({ now: new Date('2026-10-05T14:00:00.000Z') });

    assert.equal(summary.handedOver, 1);
    assert.equal(summary.late, 1);
    // Its time has passed, so it goes out at once with no schedule at all.
    assert.equal(sent[0].scheduledAt, undefined);
    assert.equal(await db.collection('scheduled').findOne({ _id: 'c' }), null);
  });

  it('returns a late mail’s slot, so the ledger and the sent log cannot both count it', async () => {
    await reserveSlots(TODAY, 1);
    await seedPending({ id: 'd', day: TODAY, scheduledAt: '2026-10-05T11:30:00.000Z' });

    await dispatchDue({ now: new Date('2026-10-05T14:00:00.000Z') });

    // It went out with no scheduled_at, so the sent log now counts it as an
    // immediate send; keeping the ledger slot too would double it.
    assert.equal((await slotUsage(TODAY)).used, 0);
  });

  it('keeps a slot spent when the mail is handed over on time', async () => {
    await reserveSlots(TODAY, 1);
    await seedPending({ id: 'e', day: TODAY, scheduledAt: '2026-10-05T11:30:00.000Z' });

    await dispatchDue({ now: NOW });

    // The sent log has it as a schedule, which the log count skips, so the ledger is
    // the only thing accounting for it.
    assert.equal((await slotUsage(TODAY)).used, 1);
  });

  it('never hands the same mail over twice', async () => {
    await reserveSlots(TODAY, 1);
    await seedPending({ id: 'f', day: TODAY, scheduledAt: '2026-10-05T11:30:00.000Z' });

    await dispatchDue({ now: NOW });
    await dispatchDue({ now: NOW });

    // The boot sweep and the midnight firing both run; only pending mail matches.
    assert.equal(sent.length, 1);
  });

  it('leaves a mail pending when the send fails, so the next sweep retries it', async () => {
    setMailSender(async () => { throw new Error('SES is having a moment'); });
    await reserveSlots(TODAY, 1);
    await seedPending({ id: 'g', day: TODAY, scheduledAt: '2026-10-05T11:30:00.000Z' });

    const summary = await dispatchDue({ now: NOW });

    assert.equal(summary.failed, 1);
    const doc = await getScheduled('g');
    assert.equal(doc.status, 'pending');
    assert.match(doc.error, /having a moment/);
  });

  it('holds a day that was missed entirely rather than sending it unasked', async () => {
    // Nothing ran on the 4th. Delivering yesterday's message today, without
    // being asked, is worse than not delivering it — and it would spend today's
    // quota doing so. It waits to be moved or dropped.
    await reserveSlots('2026-10-04', 1);
    await seedPending({ id: 'h', day: '2026-10-04', scheduledAt: '2026-10-04T11:30:00.000Z' });

    const summary = await dispatchDue({ now: NOW });

    assert.equal(summary.handedOver, 0);
    assert.equal(sent.length, 0);
    assert.equal((await getScheduled('h')).status, 'pending');
  });

  it('marks a mail whose time went by as overdue in Future', async () => {
    await reserveSlots('2026-10-04', 1);
    await seedPending({ id: 'o', day: '2026-10-04', scheduledAt: '2026-10-04T11:30:00.000Z' });

    const [row] = await listFuture({ now: NOW.getTime() });

    assert.equal(row.overdue, true);
    assert.equal(row.failed, true, 'shown in red, like a failed hand-over');
    assert.match(row.error, /time passed/i);
  });

  it('starts a parked bulk job on its delivery day', async () => {
    await db.collection('bulkJobs').insertOne({
      _id: 'job-1',
      status: 'pending',
      subject: 'Hi {{name}}',
      html: '<p>Hello {{name}}</p>',
      text: 'Hello {{name}}',
      columns: ['name'],
      tokens: ['name'],
      scheduledAt: '2026-10-05T11:30:00.000Z',
      day: TODAY,
      attachments: [],
      totals: { total: 1, sent: 0, failed: 0 },
      createdAt: '2026-10-01T09:00:00.000Z',
      updatedAt: '2026-10-01T09:00:00.000Z',
      error: null,
    });
    await db.collection('bulkRecipients').insertOne({
      _id: 'job-1:0',
      jobId: 'job-1',
      order: 0,
      email: 'person@example.test',
      vars: { name: 'Person' },
      status: 'pending',
      attempts: 0,
      resendId: null,
      error: null,
    });

    const summary = await dispatchDue({ now: NOW });
    assert.equal(summary.jobsStarted, 1);

    // The runner is started without being awaited, so let it drain.
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    assert.notEqual((await getBulkJob('job-1')).status, 'pending');
  });

  it('moves a mail out of Future once it has been handed over', async () => {
    await reserveSlots(TODAY, 1);
    await reserveSlots(TOMORROW, 1);
    await seedPending({ id: 'i', day: TODAY, scheduledAt: '2026-10-05T11:30:00.000Z' });
    await seedPending({ id: 'j', day: TOMORROW, scheduledAt: '2026-10-06T11:30:00.000Z' });

    await dispatchDue({ now: NOW });

    // Future holds only what is still here. Once the sent log has a mail it
    // belongs to the Scheduled folder, which is read from there rather than from this
    // collection, so it must not appear in both.
    const future = await listFuture({ now: NOW.getTime() });
    assert.deepEqual(future.map((mail) => mail.id), ['j']);
    assert.equal(future[0].handedOver, false);
    // Gone from here entirely once handed over — the Scheduled folder reads it
    // from the sent log, so a second copy would only be a second thing to keep right.
    assert.equal(await db.collection('scheduled').findOne({ _id: 'i' }), null);
  });

  it('puts a mail the dispatcher could not place at the top of Future, marked failed', async () => {
    setMailSender(async ({ to }) => {
      if (to[0] === 'k@example.test') throw new Error('Daily quota reached');
      return { id: 'resend-ok' };
    });
    await reserveSlots(TODAY, 1);
    await reserveSlots(TOMORROW, 1);
    await seedPending({ id: 'k', day: TODAY, scheduledAt: '2026-10-05T11:30:00.000Z' });
    await seedPending({ id: 'l', day: TOMORROW, scheduledAt: '2026-10-06T11:30:00.000Z' });

    await dispatchDue({ now: NOW });

    const future = await listFuture({ now: NOW.getTime() });
    assert.equal(future[0].id, 'k');
    assert.equal(future[0].failed, true);
    assert.match(future[0].error, /quota/i);
    assert.equal(future.find((mail) => mail.id === 'l').failed, false);
  });
});
