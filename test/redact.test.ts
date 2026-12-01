// Tests for error redaction (OC-6): upstream error text can contain the
// full RPC URL with its API key, and that text must never reach a client.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { redactUrls } from '../src/redact.js';

describe('redactUrls', () => {
  test('strips a keyed RPC URL but keeps the rest of the message', () => {
    const message =
      'HTTP request failed.\n\nStatus: 401\nURL: https://eth-mainnet.g.alchemy.com/v2/FAKEKEY123\nDetails: Must be authenticated!';
    const redacted = redactUrls(message);
    assert.ok(!redacted.includes('FAKEKEY123'), 'the key is gone');
    assert.ok(!redacted.includes('alchemy.com'), 'the host is gone');
    assert.ok(redacted.includes('[redacted-url]'));
    assert.ok(redacted.includes('Status: 401'));
    assert.ok(redacted.includes('Must be authenticated!'));
  });

  test('leaves a message without a URL untouched', () => {
    assert.strictEqual(redactUrls('sell quote returned zero'), 'sell quote returned zero');
    assert.strictEqual(redactUrls(''), '');
  });

  test('strips several URLs in one message', () => {
    const redacted = redactUrls('see https://a.example/x and http://b.example/y for details');
    assert.strictEqual(redacted, 'see [redacted-url] and [redacted-url] for details');
  });
});
