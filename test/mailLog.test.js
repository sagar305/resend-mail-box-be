import './helpers/env.js';

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import { getCollections, useDatabase } from '../src/db.js';
import {
  cancelScheduled,
  countImmediateSentSince,
  listAwaitingSchedule,
  listSent,
  rescheduleEmail,
  setMailLister,
} from '../src/services/mailClient.js';
import { createMemoryDb } from './helpers/memoryDb.js';

/*
 * SES keeps no log, so the Sent folder reads our own sentMail collection with
 * the cursor paging Resend used to provide. These run against the in-memory
 * database through the default lister — no S3, no SES.
 */

function mail(id, createdAt, extra = {}) {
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
    scheduled_at: null,
    last_event: 'sent',
    ...extra,
  };
}

beforeEach(async () => {
  useDatabase(createMemoryDb());
  setMailLister(null);
  const { sentMail } = getCollections();
  // Ten sent mails a minute apart, newest last.
  for (let index = 0; index < 10; index += 1) {
    const at = new Date(Date.UTC(2026, 11, 15, 10, index)).toISOString();
    await sentMail.insertOne(mail(`m${index}`, at));
  }
});

describe('sent log paging', () => {
  it('lists newest first and pages older with `after`', async () => {
    const first = await listSent({ limit: 4 });
    assert.deepEqual(first.messages.map((m) => m.id), ['m9', 'm8', 'm7', 'm6']);
    assert.equal(first.hasMore, true);

    const second = await listSent({ limit: 4, after: 'm6' });
    assert.deepEqual(second.messages.map((m) => m.id), ['m5', 'm4', 'm3', 'm2']);

    const last = await listSent({ limit: 4, after: 'm2' });
    assert.deepEqual(last.messages.map((m) => m.id), ['m1', 'm0']);
    assert.equal(last.hasMore, false);
  });

  it('breaks created_at ties by id so nothing is skipped or repeated', async () => {
    const { sentMail } = getCollections();
    const same = new Date(Date.UTC(2026, 11, 15, 11, 0)).toISOString();
    for (const id of ['t1', 't2', 't3']) await sentMail.insertOne(mail(id, same));

    const first = await listSent({ limit: 2 });
    const second = await listSent({ limit: 2, after: first.messages.at(-1).id });
    assert.deepEqual(
      [...first.messages, ...second.messages].map((m) => m.id),
      ['t3', 't2', 't1', 'm9'],
    );
  });

  it('keeps held mail out of Sent and in the Scheduled list', async () => {
    const { sentMail } = getCollections();
    const later = new Date(Date.now() + 3_600_000).toISOString();
    await sentMail.insertOne(mail('held', new Date().toISOString(), {
      last_event: 'scheduled', scheduled_at: later,
    }));

    const sent = await listSent({ limit: 3 });
    assert.ok(!sent.messages.some((m) => m.id === 'held'));

    const held = await listAwaitingSchedule();
    assert.deepEqual(held.map((m) => m.id), ['held']);
  });

  it('counts immediate sends since a cutoff, not held or failed ones', async () => {
    const { sentMail } = getCollections();
    await sentMail.insertOne(mail('failed', new Date(Date.UTC(2026, 11, 15, 10, 30)).toISOString(), {
      last_event: 'failed',
    }));
    const { count, complete } = await countImmediateSentSince(
      new Date(Date.UTC(2026, 11, 15, 10, 5)).toISOString(),
    );
    assert.equal(count, 5);
    assert.equal(complete, true);
  });
});

describe('held mail', () => {
  it('can be rescheduled while held, and not once sent', async () => {
    const { sentMail } = getCollections();
    await sentMail.insertOne(mail('h1', new Date().toISOString(), {
      last_event: 'scheduled', scheduled_at: '2026-12-20T10:00:00.000Z',
    }));

    await rescheduleEmail('h1', '2026-12-21T10:00:00.000Z');
    assert.equal((await sentMail.findOne({ _id: 'h1' })).scheduled_at, '2026-12-21T10:00:00.000Z');

    await assert.rejects(rescheduleEmail('m1', '2026-12-21T10:00:00.000Z'), { status: 409 });
  });

  it('refuses to cancel mail that has already gone', async () => {
    await assert.rejects(cancelScheduled('m1'), { status: 409 });
  });
});

describe('scheduled mail held by Resend (SCHEDULED_MAIL_PROVIDER=resend)', () => {
  it('is cancelled and moved in Resend, and never claimed by the SES tick', async () => {
    const { setResendClient } = await import('../src/services/resendScheduler.js');
    const { sendDueHeldMail } = await import('../src/services/mailClient.js');
    const calls = [];
    setResendClient({
      emails: {
        cancel: async (id) => { calls.push(['cancel', id]); return { data: {}, error: null }; },
        update: async (arg) => { calls.push(['update', arg]); return { data: {}, error: null }; },
      },
    });

    const { sentMail } = getCollections();
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const past = new Date(Date.now() - 60_000).toISOString();
    await sentMail.insertOne(mail('r1', new Date().toISOString(), {
      provider: 'resend', resend_id: 'rs-1', last_event: 'scheduled', scheduled_at: future,
    }));
    await sentMail.insertOne(mail('r2', new Date().toISOString(), {
      provider: 'resend', resend_id: 'rs-2', last_event: 'scheduled', scheduled_at: past,
    }));

    await rescheduleEmail('r1', '2026-12-30T10:00:00.000Z');
    assert.deepEqual(calls.at(-1), ['update', { id: 'rs-1', scheduledAt: '2026-12-30T10:00:00.000Z' }]);

    // The tick only marks Resend's due mail as sent; it sends nothing itself.
    const summary = await sendDueHeldMail();
    assert.deepEqual(summary, { sent: 0, failed: 0 });
    assert.equal((await sentMail.findOne({ _id: 'r2' })).last_event, 'sent');

    await cancelScheduled('r1');
    assert.deepEqual(calls.at(-1), ['cancel', 'rs-1']);
    assert.equal(await sentMail.findOne({ _id: 'r1' }), null);

    setResendClient(null);
  });
});
