import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicClient, fallback, http } from 'viem';
import { mainnet } from 'viem/chains';
import { simulateTrade } from '../src/simulator.js';

test('quotes an ETH → USDC → ETH round trip on mainnet', { timeout: 30_000 }, async () => {
  const client = createPublicClient({
    chain: mainnet,
    transport: fallback([
      http(process.env.RPC_URL || 'https://ethereum.publicnode.com', { timeout: 5_000 }),
      http(process.env.RPC_URL_FALLBACK || 'https://eth.llamarpc.com', { timeout: 5_000 }),
    ], { retryCount: 0 }),
  });
  const result = await simulateTrade(client, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48');

  assert.equal(result.buyOk, true, result.error);
  assert.equal(result.sellOk, true, result.error);
  for (const tax of [result.buyTaxPct, result.sellTaxPct]) {
    assert.ok(tax !== null && tax >= 0 && tax < 1, `Expected tax below 1%, got ${tax}`);
  }
});
