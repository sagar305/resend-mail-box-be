import './helpers/env.js';

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { getCollections, useDatabase } from '../src/db.js';
import { utcDay } from '../src/lib/schedule.js';
import { createBulkJob, getBulkJob } from '../src/services/bulkJobs.js';
import { listAwaitingSchedule, setMailSender } from '../src/services/mailClient.js';
import { cancelScheduledMail, rescheduleMail, scheduleMail } from '../src/services/scheduled.js';
import { slotUsage } from '../src/services/slots.js';
import { createMemoryDb } from './helpers/memoryDb.js';

/*
 * Scheduled mail is written to the sent log the moment it is booked, with its
 * slot charged to the delivery day. There is no waiting stage and no daily
 * hand-over, so a mail for next week and one for later today take the same path.
 */

const db = createMemoryDb();
// Relative to now, so the dates never drift into the past.
const NEXT_WEEK = new Date(Date.now() + 7 * 86_400_000).toISOString();
const WEEK_DAY = utcDay(NEXT_WEEK);
const IN_TEN_DAYS = new Date(Date.now() + 10 * 86_400_000).toISOString();
const TEN_DAY = utcDay(IN_TEN_DAYS);

function heldMail(id, scheduledAt, createdAt = new Date().toISOString()) {
  return {
    _id: id,
    id,
    from: 'mailbox@example.test',
    to: ['someone@example.test'],
    cc: [],
    bcc: [],
    reply_to: [],
    subject: `Mail ${id}`,
    has_html: false,
    has_text: false,
    attachments: [],
    created_at: createdAt,
    scheduled_at: scheduledAt,
    last_event: 'scheduled',
  };
}

const basePayload = {
  to: ['someone@example.test'],
  cc: [],
  bcc: [],
  subject: 'Hello',
  html: '<p>Hello</p>',
  text: 'Hello',
  attachments: [],
};

beforeEach(() => {
  db.reset();
  useDatabase(db);
  setMailSender(null);
});

describe('scheduleMail', () => {
  it('writes the mail straight away with its time, charging the delivery day', async () => {
    const sent = [];
    setMailSender(async (payload) => { sent.push(payload); return { id: 'held-1' }; });

    const result = await scheduleMail({ ...basePayload, scheduledAt: NEXT_WEEK });

    assert.equal(result.id, 'held-1');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].scheduledAt, NEXT_WEEK);
    assert.equal((await slotUsage(WEEK_DAY)).used, 1);
    assert.equal((await slotUsage(utcDay(new Date()))).used, 0);
  });

  it('gives the slot back when the write fails', async () => {
    setMailSender(async () => { throw new Error('S3 is having a moment'); });

    await assert.rejects(scheduleMail({ ...basePayload, scheduledAt: NEXT_WEEK }));
    assert.equal((await slotUsage(WEEK_DAY)).used, 0);
  });
});

describe('held mail in the Scheduled folder', () => {
  it('lists every held mail soonest first, however old its record', async () => {
    const { sentMail } = getCollections();
    // Booked long ago, under a pile of newer sent mail.
    await sentMail.insertOne(heldMail('old', IN_TEN_DAYS, '2026-01-01T00:00:00.000Z'));
    for (let index = 0; index < 350; index += 1) {
      await sentMail.insertOne({
        ...heldMail(`s${index}`, null), last_event: 'sent', scheduled_at: null,
      });
    }
    await sentMail.insertOne(heldMail('soon', NEXT_WEEK));

    const held = await listAwaitingSchedule();
    assert.deepEqual(held.map((mail) => mail.id), ['soon', 'old']);
  });

  it('is cancelled and its slot returned to its own day', async () => {
    const { sentMail, scheduleCounters } = getCollections();
    await sentMail.insertOne(heldMail('h1', NEXT_WEEK));
    await scheduleCounters.insertOne({ _id: WEEK_DAY, count: 1 });

    await cancelScheduledMail('h1');
    assert.equal(await sentMail.findOne({ _id: 'h1' }), null);
    assert.equal((await slotUsage(WEEK_DAY)).used, 0);
  });

  it('is moved to another day, taking its slot along', async () => {
    const { sentMail, scheduleCounters } = getCollections();
    await sentMail.insertOne(heldMail('h2', NEXT_WEEK));
    await scheduleCounters.insertOne({ _id: WEEK_DAY, count: 1 });

    await rescheduleMail('h2', IN_TEN_DAYS);
    assert.equal((await sentMail.findOne({ _id: 'h2' })).scheduled_at, IN_TEN_DAYS);
    assert.equal((await slotUsage(WEEK_DAY)).used, 0);
    assert.equal((await slotUsage(TEN_DAY)).used, 1);
  });
});

describe('scheduled bulk send', () => {
  it('runs at once for a later day and holds one mail per recipient', async () => {
    const sent = [];
    setMailSender(async (payload) => { sent.push(payload); return { id: `held-${sent.length}` }; });

    const created = await createBulkJob({
      subject: 'Hi',
      html: '<p>Hi</p>',
      text: 'Hi',
      columns: [],
      recipients: [{ email: 'a@example.test' }, { email: 'b@example.test' }],
      attachments: [],
      scheduledAt: NEXT_WEEK,
    });
    // Not parked waiting for its day.
    assert.equal(created.status, 'running');

    for (let tries = 0; tries < 50; tries += 1) {
      if ((await getBulkJob(created.id)).status !== 'running') break;
      await new Promise((resolve) => { setTimeout(resolve, 10); });
    }

    const job = await getBulkJob(created.id, { withRecipients: true });
    assert.equal(job.status, 'completed');
    assert.equal(sent.length, 2);
    assert.ok(sent.every((mail) => mail.scheduledAt === NEXT_WEEK));
    assert.ok(job.recipients.every((recipient) => recipient.status === 'scheduled'));
    assert.equal((await slotUsage(WEEK_DAY)).used, 2);
  });
});
