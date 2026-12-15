import './helpers/env.js';

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { config } from '../src/config.js';
import { emailOf, nameOf, resolveFrom, splitAddressList } from '../src/lib/fromAddress.js';
import { normalizeComposePayload } from '../src/lib/validation.js';

describe('sending addresses', () => {
  it('splits a list without breaking on commas inside names or brackets', () => {
    assert.deepEqual(
      splitAddressList('Sagar Bansal <sagar@x.com>, "Bansal, Sagar" <s2@x.com>,support@x.com'),
      ['Sagar Bansal <sagar@x.com>', '"Bansal, Sagar" <s2@x.com>', 'support@x.com'],
    );
  });

  it('reads the bare email and display name', () => {
    assert.equal(emailOf('Sagar Bansal <Sagar.Bansal@X.com>'), 'sagar.bansal@x.com');
    assert.equal(nameOf('Sagar Bansal <sagar@x.com>'), 'Sagar Bansal');
    assert.equal(nameOf('sagar@x.com'), null);
  });

  it('defaults to the first address and only accepts configured ones', () => {
    const original = [...config.mailboxAddresses];
    const originalDefault = config.mailboxAddress;
    config.mailboxAddresses.splice(0, config.mailboxAddresses.length,
      'Sagar Bansal <sagar@x.com>', 'Support <support@x.com>');
    config.mailboxAddress = config.mailboxAddresses[0];
    try {
      assert.equal(resolveFrom(undefined), 'Sagar Bansal <sagar@x.com>');
      assert.equal(resolveFrom('SUPPORT@x.com'), 'Support <support@x.com>');
      assert.equal(resolveFrom('Anything <support@x.com>'), 'Support <support@x.com>');
      assert.throws(() => resolveFrom('ceo@x.com'), { status: 422 });

      const payload = normalizeComposePayload({ from: 'support@x.com', to: 'a@b.com', subject: 's', html: '<p>x</p>' });
      assert.equal(payload.from, 'Support <support@x.com>');
    } finally {
      config.mailboxAddresses.splice(0, config.mailboxAddresses.length, ...original);
      config.mailboxAddress = originalDefault;
    }
  });
});
