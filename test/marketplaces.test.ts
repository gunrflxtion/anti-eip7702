import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { lookupMarketplace, isMarketplace, MARKETPLACES } from '../src/marketplaces.js';

describe('marketplace registry (verified addresses only)', () => {
  test('OpenSea Seaport 1.5 and 1.6 resolve by address', () => {
    assert.strictEqual(
      lookupMarketplace('0x0000000000000068F116a894984e2DB1123eB395')?.name,
      'OpenSea Seaport 1.6',
    );
    assert.strictEqual(
      lookupMarketplace('0x00000000000000ADc04C56Bf30aC9d3c0aAF14dC')?.name,
      'OpenSea Seaport 1.5',
    );
  });

  test('lookup is case-insensitive', () => {
    assert.strictEqual(
      lookupMarketplace('0x0000000000000068f116a894984e2db1123eb395')?.name,
      'OpenSea Seaport 1.6',
    );
  });

  test('unknown addresses resolve to nothing', () => {
    assert.strictEqual(
      lookupMarketplace('0x1111111111111111111111111111111111111111'),
      undefined,
    );
    assert.strictEqual(
      isMarketplace('0x1111111111111111111111111111111111111111'),
      false,
    );
  });

  test('registry only holds verified entries', () => {
    assert.ok(MARKETPLACES.length >= 2);
    assert.ok(MARKETPLACES.every((m) => m.name.startsWith('OpenSea Seaport')));
  });
});
