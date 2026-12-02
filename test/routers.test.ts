import { test, describe } from 'node:test';
import assert from 'node:assert';
import { lookupRouter, shortRouter } from '../src/routers.js';

describe('lookupRouter', () => {
  test('Uniswap Universal Router resolves per chain', () => {
    assert.strictEqual(
      lookupRouter('0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85', 1),
      'Uniswap',
    );
    assert.strictEqual(
      lookupRouter('0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40', 8453),
      'Uniswap',
    );
    // Same address on another chain is a different router (or none).
    assert.strictEqual(
      lookupRouter('0x23617e59A5925b2A4Bf75d73ff6711cD0b29De85', 8453),
      null,
    );
  });

  test('1inch V6 resolves on every chain', () => {
    const v6 = '0x111111125421cA6dc452d289314280a0f8842A65';
    assert.strictEqual(lookupRouter(v6, 1), '1inch');
    assert.strictEqual(lookupRouter(v6, 8453), '1inch');
    assert.strictEqual(lookupRouter(v6), '1inch');
  });

  test('ParaSwap Augustus resolves', () => {
    assert.strictEqual(
      lookupRouter('0xDEF171Fe48CF0115B1d80b88dc8eAB59176FEe57', 1),
      'ParaSwap',
    );
  });

  test('OKX DEX routers resolve', () => {
    assert.strictEqual(
      lookupRouter('0x7D0CcAa3Fac1e5A943c5168b6CEd828691b46B36', 1),
      'OKX DEX',
    );
    assert.strictEqual(
      lookupRouter('0x6088d94C5a40CEcd3ae2D4e0710cA687b91c61d0', 42161),
      'OKX DEX',
    );
  });

  test('Bitget Swap router and bridge resolve', () => {
    assert.strictEqual(
      lookupRouter('0xD1ca1F4dBB645710f5D5a9917AA984a47524f49A', 56),
      'Bitget Swap',
    );
    assert.strictEqual(
      lookupRouter('0x22cE84A7F86662b78E49C6ec9E51D60FddE7b70A', 56),
      'Bitget Swap',
    );
  });

  test('unknown router returns null, shortRouter formats it', () => {
    assert.strictEqual(
      lookupRouter('0x0000000000000000000000000000000000000001', 1),
      null,
    );
    assert.strictEqual(
      shortRouter('0xD1ca1F4dBB645710f5D5a9917AA984a47524f49A'),
      '0xD1ca...f49A',
    );
    // Invalid address never throws.
    assert.strictEqual(lookupRouter('not-an-address'), null);
  });
});
