import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createPublicClient, http } from 'viem';
import { mainnet } from 'viem/chains';
import { analyzeToken } from '../src/analyzer.js';

const USDC = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';
// CRD: documented honeypot (DexSheet rug check, 29 Nov 2026) — holders cannot
// sell, 100% sell tax. Owner holds ~96% of supply across 2 holders.
const CRD = '0x2a05c149c47a4a7c840cd3cf575c7f6bf08989df';

const client = createPublicClient({
  chain: mainnet,
  transport: http(process.env.RPC_URL ?? 'https://ethereum.publicnode.com'),
});

// Live tests: need network access to mainnet RPC and GoPlus. Skipped by
// default; run with LIVE_TESTS=1.
describe('analyzer (live)', { timeout: 30000, skip: !process.env.LIVE_TESTS }, () => {
  test('analyzeToken on USDC returns expected metadata and non-empty checks', async () => {
    const result = await analyzeToken(client, USDC);

    assert.strictEqual(result.address.toLowerCase(), USDC.toLowerCase());
    assert.strictEqual(result.name, 'USD Coin');
    assert.strictEqual(result.symbol, 'USDC');
    assert.strictEqual(result.decimals, 6);

    // goplus may be present or unknown, but never throw
    assert.ok(result.goplus === null || typeof result.goplus === 'object');

    // checks array should be non-empty and have expected ids
    assert.ok(Array.isArray(result.checks));
    assert.ok(result.checks.length > 0);

    const checkIds = result.checks.map((c) => c.id);
    assert.ok(checkIds.includes('goplus-honeypot'));
    assert.ok(checkIds.includes('sell-tax'));
    assert.ok(checkIds.includes('buy-tax'));
    assert.ok(checkIds.includes('owner-mint'));
    assert.ok(checkIds.includes('owner-blacklist'));
    assert.ok(checkIds.includes('owner-pause'));
    assert.ok(checkIds.includes('proxy'));
    assert.ok(checkIds.includes('max-tx'));
    assert.ok(checkIds.includes('holder-concentration'));

    // Each check should have valid status
    for (const check of result.checks) {
      assert.ok(['pass', 'warn', 'fail', 'unknown'].includes(check.status));
      assert.ok(typeof check.weight === 'number');
      assert.ok(typeof check.detail === 'string');
    }
  });

  test('analyzeToken on CRD flags extreme holder concentration', async () => {
    const result = await analyzeToken(client, CRD);
    const check = result.checks.find((c) => c.id === 'holder-concentration');
    assert.ok(check, 'holder-concentration check present');
    assert.strictEqual(check.status, 'fail');
    assert.ok(result.goplus !== null, 'GoPlus data present for CRD');
  });
});

describe('analyzer (mocked)', () => {
  test('an unparseable GoPlus sell_tax reads as unknown, not pass', async () => {
    const originalFetch = globalThis.fetch;
    const fakeClient: any = {
      readContract: async () => {
        throw new Error('no on-chain data');
      },
      getStorageAt: async () => '0x' + '00'.repeat(32),
      getBytecode: async () => '0x',
    };
    (globalThis as any).fetch = async (_url: string) => ({
      ok: true,
      json: async () => ({
        result: {
          [USDC.toLowerCase()]: {
            is_honeypot: '0',
            cannot_sell_all: '0',
            buy_tax: '5',
            sell_tax: 'not-a-number',
            owner_address: '0x0000000000000000000000000000000000000000',
            holder_count: '100',
            owner_percent: '0.01',
          },
        },
      }),
    });
    try {
      const result = await analyzeToken(fakeClient, USDC as `0x${string}`);
      assert.strictEqual(result.goplus?.sellTax, null);
      const sellTax = result.checks.find((c) => c.id === 'sell-tax');
      assert.ok(sellTax, 'sell-tax check present');
      assert.strictEqual(sellTax.status, 'unknown');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
