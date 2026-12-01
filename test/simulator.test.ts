import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicClient, fallback, http } from 'viem';
import { mainnet } from 'viem/chains';
import { simulateTrade } from '../src/simulator.js';

// Live test: needs network access to mainnet RPC. Skipped by default;
// run with LIVE_TESTS=1. The fallback below used to be eth.llamarpc.com,
// which now returns a Cloudflare error page, so it is eth.drpc.org.
test('quotes an ETH → USDC → ETH round trip on mainnet', { timeout: 30_000, skip: !process.env.LIVE_TESTS }, async () => {
  const client = createPublicClient({
    chain: mainnet,
    transport: fallback([
      http(process.env.RPC_URL || 'https://ethereum.publicnode.com', { timeout: 5_000 }),
      http(process.env.RPC_URL_FALLBACK || 'https://eth.drpc.org', { timeout: 5_000 }),
    ], { retryCount: 0 }),
  });
  const result = await simulateTrade(client, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');

  assert.equal(result.buyOk, true, result.error);
  assert.equal(result.sellOk, true, result.error);
  for (const tax of [result.buyTaxPct, result.sellTaxPct]) {
    assert.ok(tax !== null && tax >= 0 && tax < 1, `Expected tax below 1%, got ${tax}`);
  }
});

test('a failing RPC never leaks its URL into sim.error (mocked)', async () => {
  const fakeClient: any = {
    readContract: async () => {
      throw new Error(
        'HTTP request failed.\n\nStatus: 401\nURL: https://eth-mainnet.g.alchemy.com/v2/FAKEKEY123\nDetails: Must be authenticated!',
      );
    },
    getBytecode: async () => '0x',
  };
  const result = await simulateTrade(fakeClient, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');
  assert.strictEqual(result.buyOk, false);
  assert.ok(result.error, 'an error is reported');
  assert.ok(!result.error!.includes('FAKEKEY123'), 'the key must not reach sim.error');
  assert.ok(!result.error!.includes('alchemy.com'), 'the host must not reach sim.error');
  assert.ok(result.error!.includes('[redacted-url]'));
});
