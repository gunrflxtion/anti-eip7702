import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { assessTokenRisk, verifiedTokenSymbol } from '../src/risk/tokenRisk.js';

describe('token risk (verified | unknown | flagged, never SAFE)', () => {
  test('well-known tokens are verified', () => {
    assert.strictEqual(
      assessTokenRisk('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'),
      'verified',
    );
    assert.strictEqual(
      assessTokenRisk('0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'),
      'verified',
    );
    assert.strictEqual(
      verifiedTokenSymbol('0xdAC17F958D2ee523a2206206994597C13D831ec7'),
      'USDT',
    );
  });

  test('anything else is unknown, never safe', () => {
    assert.strictEqual(
      assessTokenRisk('0x1111111111111111111111111111111111111111'),
      'unknown',
    );
    assert.strictEqual(assessTokenRisk('not-an-address'), 'unknown');
  });

  test('denylisted tokens are flagged', () => {
    const flagged = new Set(['0x1111111111111111111111111111111111111111']);
    assert.strictEqual(
      assessTokenRisk('0x1111111111111111111111111111111111111111', flagged),
      'flagged',
    );
    // A flagged token stays flagged even if it were verified.
    const flaggedWeth = new Set(['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2']);
    assert.strictEqual(
      assessTokenRisk('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', flaggedWeth),
      'flagged',
    );
  });
});
