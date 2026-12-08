import './helpers/env.js';

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';

import { listSent, setMailLister } from '../src/services/resendClient.js';

/*
 * Sent has to show everything ever sent, not just what is left after a page is
 * filtered.
 *
 * A morning's dispatch puts a hundred scheduled mails at the top of Resend's
 * log — all created the same minute — so a naive page of twenty comes back
 * entirely scheduled, and Sent looks like it holds only today's mail with
 * everything older stranded behind empty pages.
 */

/** A log page: `held` scheduled mails first, then delivered ones. */
function fakeLog({ held = 0, delivered = 0, hasMore = false } = {}) {
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const data = [
    ...Array.from({ length: held }, (_unused, index) => ({
      id: `held-${index}`,
      last_event: 'scheduled',
      scheduled_at: future,
      created_at: new Date().toISOString(),
      from: 'me@example.test',
      to: ['someone@example.test'],
      subject: 'Scheduled',
    })),
    ...Array.from({ length: delivered }, (_unused, index) => ({
      id: `sent-${index}`,
      last_event: 'delivered',
      scheduled_at: null,
      created_at: new Date().toISOString(),
      from: 'me@example.test',
      to: ['someone@example.test'],
      subject: 'Delivered',
    })),
  ];
  return { data: { data, has_more: hasMore }, error: null };
}

afterEach(() => setMailLister(null));

describe('listSent', () => {
  it('fills a page even when scheduled mail sits in front of it', async () => {
    // The reported case: 78 scheduled at the top, older sent mail behind them.
    setMailLister(async () => fakeLog({ held: 78, delivered: 40 }));

    const { messages } = await listSent({ limit: 20 });

    assert.equal(messages.length, 20, 'a full page, not what survived a filter');
    assert.ok(messages.every((mail) => mail.subject === 'Delivered'));
  });

  it('reads further pages when one is entirely scheduled mail', async () => {
    const pages = [
      fakeLog({ held: 100, hasMore: true }),
      fakeLog({ held: 100, hasMore: true }),
      fakeLog({ delivered: 30 }),
    ];
    let call = 0;
    setMailLister(async () => pages[call++] ?? fakeLog());

    const { messages } = await listSent({ limit: 20 });

    assert.equal(messages.length, 20);
    assert.equal(call, 3, 'kept reading until it had a page to show');
  });

  it('says there is more when it stopped mid-page', async () => {
    setMailLister(async () => fakeLog({ delivered: 50 }));
    const { hasMore } = await listSent({ limit: 20 });
    assert.equal(hasMore, true);
  });

  it('says there is no more once the log runs out', async () => {
    setMailLister(async () => fakeLog({ delivered: 5 }));
    const { messages, hasMore } = await listSent({ limit: 20 });
    assert.equal(messages.length, 5);
    assert.equal(hasMore, false);
  });

  it('gives up rather than reading forever', async () => {
    // Nothing but scheduled mail, every page claiming more.
    let call = 0;
    setMailLister(async () => { call += 1; return fakeLog({ held: 100, hasMore: true }); });

    const { messages } = await listSent({ limit: 20 });

    assert.deepEqual(messages, []);
    assert.ok(call <= 5, `stopped after ${call} reads`);
  });
});
