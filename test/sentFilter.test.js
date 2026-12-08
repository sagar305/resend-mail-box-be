import './helpers/env.js';

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isAwaitingSchedule } from '../src/services/resendClient.js';

/*
 * The rule that keeps unsent mail out of Sent.
 *
 * Resend's list returns scheduled and delivered mail together, so this single
 * decision is what separates the two folders. It had been missing, and Sent was
 * listing mail that had not gone out.
 */

const NOW = new Date('2026-12-10T12:00:00.000Z').getTime();

describe('isAwaitingSchedule', () => {
  it('holds back mail Resend still has scheduled', () => {
    assert.equal(
      isAwaitingSchedule({ last_event: 'scheduled', scheduled_at: '2026-12-10T17:15:00.000Z' }, NOW),
      true,
    );
  });

  it('lets through mail that has been delivered', () => {
    assert.equal(isAwaitingSchedule({ last_event: 'delivered' }, NOW), false);
  });

  it('lets through a plain immediate send', () => {
    assert.equal(isAwaitingSchedule({ last_event: 'sent', scheduled_at: null }, NOW), false);
  });

  it('lets through mail that was scheduled and has since gone', () => {
    // Once it is out, Sent is exactly where it belongs — the schedule it used to
    // carry does not keep it out forever.
    assert.equal(
      isAwaitingSchedule({ last_event: 'delivered', scheduled_at: '2026-12-10T09:00:00.000Z' }, NOW),
      false,
    );
  });

  it('holds back a future schedule even before last_event catches up', () => {
    // The moments around hand-over, where Resend has it but the event has not
    // been written yet.
    assert.equal(
      isAwaitingSchedule({ last_event: null, scheduled_at: '2026-12-10T17:15:00.000Z' }, NOW),
      true,
    );
  });
});
