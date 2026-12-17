import './helpers/env.js';

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { useDatabase } from '../src/db.js';
import { utcDay } from '../src/lib/schedule.js';
import {
  cancelBulkJob,
  cancelBulkRecipient,
  listParkedBulkRecipients,
  rescheduleBulkRecipient,
} from '../src/services/bulkJobs.js';
import { reserveSlots, slotUsage } from '../src/services/slots.js';
import { createMemoryDb } from './helpers/memoryDb.js';

/*
 * A parked bulk send, one row per recipient.
 *
 * Cancelling one used to reach for the sent log with the job's id and come back
 * "Email not found": a parked job has nothing in the sent log yet, and a job id is
 * not a mail id. These are the operations that replace that.
 */

const db = createMemoryDb();
const daysFromNow = (count) => utcDay(new Date(Date.now() + count * 86_400_000));
const DAY = daysFromNow(2);
const LATER = daysFromNow(5);
const AT = `${DAY}T17:15:00.000Z`;
const AT_LATER = `${LATER}T17:15:00.000Z`;

async function seedParkedJob({ id = 'job-1', emails = ['a@example.test', 'b@example.test'] } = {}) {
  // createBulkJob claims a slot per recipient before writing anything, so the
  // ledger has to start where the real thing would leave it.
  await reserveSlots(DAY, emails.length);
  await db.collection('bulkJobs').insertOne({
    _id: id,
    status: 'pending',
    subject: 'Hi {{name}}',
    html: '<p>Hello {{name}}</p>',
    text: 'Hello {{name}}',
    columns: ['name'],
    tokens: ['name'],
    scheduledAt: AT,
    day: DAY,
    attachments: [],
    totals: { total: emails.length, sent: 0, failed: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    error: null,
  });
  await db.collection('bulkRecipients').insertMany(emails.map((email, index) => ({
    _id: `${id}:${index}`,
    jobId: id,
    order: index,
    email,
    vars: { name: email.split('@')[0] },
    status: 'pending',
    scheduledAt: AT,
    day: DAY,
    attempts: 0,
    resendId: null,
    error: null,
  })));
}

beforeEach(() => {
  db.reset();
  useDatabase(db);
});

describe('listParkedBulkRecipients', () => {
  it('gives one row per recipient, not one per job', async () => {
    await seedParkedJob();
    const rows = await listParkedBulkRecipients();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((row) => row.to[0]).sort(), ['a@example.test', 'b@example.test']);
  });

  it('renders each row with that recipient’s own values', async () => {
    // The folder showed the raw template before, so every row read "Hi {{name}}".
    await seedParkedJob({ emails: ['angela@example.test'] });
    const [row] = await listParkedBulkRecipients();
    assert.equal(row.subject, 'Hi angela');
    assert.ok(!row.subject.includes('{{'));
  });

  it('carries the job id, so the row knows what to act on', async () => {
    await seedParkedJob();
    const [row] = await listParkedBulkRecipients();
    assert.equal(row.jobId, 'job-1');
    assert.equal(row.kind, 'bulk-recipient');
  });
});

describe('cancelBulkRecipient', () => {
  it('drops one and returns its slot, leaving the rest alone', async () => {
    await seedParkedJob();
    const before = (await slotUsage(DAY)).used;

    await cancelBulkRecipient('job-1:0');

    assert.equal((await slotUsage(DAY)).used, before - 1);
    const rows = await listParkedBulkRecipients();
    assert.deepEqual(rows.map((row) => row.to[0]), ['b@example.test']);
  });

  it('cancels the job once its last recipient is gone', async () => {
    await seedParkedJob({ emails: ['only@example.test'] });
    await cancelBulkRecipient('job-1:0');

    // Nothing left to send, so it must not sit in the folder claiming otherwise.
    const job = await db.collection('bulkJobs').findOne({ _id: 'job-1' });
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(await listParkedBulkRecipients(), []);
  });
});

describe('rescheduleBulkRecipient', () => {
  it('moves one recipient without disturbing the others', async () => {
    await seedParkedJob();
    await rescheduleBulkRecipient('job-1:0', AT_LATER);

    const rows = await listParkedBulkRecipients();
    const moved = rows.find((row) => row.to[0] === 'a@example.test');
    const stayed = rows.find((row) => row.to[0] === 'b@example.test');
    assert.equal(moved.scheduledAt, AT_LATER);
    assert.equal(stayed.scheduledAt, AT);
  });

  it('moves the slot to the new day as well', async () => {
    await seedParkedJob();
    const dayBefore = (await slotUsage(DAY)).used;

    await rescheduleBulkRecipient('job-1:0', AT_LATER);

    assert.equal((await slotUsage(DAY)).used, dayBefore - 1);
    assert.equal((await slotUsage(LATER)).used, 1);
  });
});

describe('cancelBulkJob', () => {
  it('drops the whole job and returns every waiting slot', async () => {
    await seedParkedJob({ emails: ['a@x.test', 'b@x.test', 'c@x.test'] });
    const before = (await slotUsage(DAY)).used;

    const result = await cancelBulkJob('job-1');

    assert.equal(result.cancelled, 3);
    assert.equal((await slotUsage(DAY)).used, before - 3);
    assert.deepEqual(await listParkedBulkRecipients(), []);
  });

  it('refuses once the job is already running', async () => {
    await seedParkedJob();
    await db.collection('bulkJobs').updateOne({ _id: 'job-1' }, { $set: { status: 'running' } });

    // Some of it is in the sent log by then, so it cannot be dropped wholesale.
    await assert.rejects(() => cancelBulkJob('job-1'), (error) => error.code === 'invalid_state');
  });

  it('returns slots to each recipient’s own day after one was moved', async () => {
    await seedParkedJob();
    await rescheduleBulkRecipient('job-1:0', AT_LATER);

    await cancelBulkJob('job-1');

    // The moved one's slot has to come back from the day it was moved to.
    assert.equal((await slotUsage(DAY)).used, 0);
    assert.equal((await slotUsage(LATER)).used, 0);
  });
});

describe('overdue bulk recipients', () => {
  it('marks one whose time went by, and leaves it for a decision', async () => {
    await seedParkedJob();
    // Push it into the past, as a dispatch that never ran would leave it.
    const gone = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await db.collection('bulkRecipients').updateOne(
      { _id: 'job-1:0' },
      { $set: { scheduledAt: gone, day: gone.slice(0, 10) } },
    );

    const rows = await listParkedBulkRecipients();
    const stuck = rows.find((row) => row.to[0] === 'a@example.test');
    const waiting = rows.find((row) => row.to[0] === 'b@example.test');

    assert.equal(stuck.overdue, true);
    assert.equal(stuck.failed, true, 'shown in red');
    assert.match(stuck.error, /time passed/i);
    // The rest of the send is untouched and still merely early.
    assert.equal(waiting.overdue, false);
    assert.equal(waiting.failed, false);
  });

  it('can be given a new time, which clears the warning', async () => {
    await seedParkedJob({ emails: ['late@example.test'] });
    const gone = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await db.collection('bulkRecipients').updateOne(
      { _id: 'job-1:0' },
      { $set: { scheduledAt: gone, day: gone.slice(0, 10) } },
    );

    await rescheduleBulkRecipient('job-1:0', AT_LATER);

    const [row] = await listParkedBulkRecipients();
    assert.equal(row.overdue, false);
    assert.equal(row.failed, false);
    assert.equal(row.scheduledAt, AT_LATER);
  });
});
