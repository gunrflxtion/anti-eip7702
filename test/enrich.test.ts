import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatTokenAmount,
  enrichSwapRoute,
  createEnrichQueue,
  SWAP_V3_TOPIC,
} from '../src/enrich.js';
import type { InferredSwap } from '../src/swapInfer.js';

describe('formatTokenAmount', () => {
  test('formats with decimals + symbol when metadata resolves', () => {
    assert.strictEqual(
      formatTokenAmount(120_000000n, { decimals: 6, symbol: 'USDC', name: 'USD Coin' }, '0xabc'),
      '120 USDC',
    );
    assert.strictEqual(
      formatTokenAmount(1_500000000000000000n, { decimals: 18, symbol: 'WETH', name: null }, '0xabc'),
      '1.5 WETH',
    );
  });

  test('falls back to raw amount + short token when metadata is missing', () => {
    assert.strictEqual(
      formatTokenAmount(500n, null, '0xdAC17F958D2ee523a2206206994597C13D831ec7'),
      '500 (raw) 0xdAC1...1ec7',
    );
  });
});

describe('enrichSwapRoute', () => {
  test('finds the pool + dex from a V3 Swap log in the receipt', async () => {
    const swap: InferredSwap = {
      wallet: '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09',
      tokenOut: '0xaaa',
      tokenIn: '0xbbb',
      amountOut: 1n,
      amountIn: 2n,
      txHash: '0xabc',
      blockNumber: 1,
    };
    const pool = '0x1111111111111111111111111111111111111111';
    const client = {
      getTransactionReceipt: async () => ({
        logs: [{ address: pool, topics: [SWAP_V3_TOPIC] }],
      }),
    } as any;
    const route = await enrichSwapRoute(client, swap);
    assert.deepStrictEqual(route, { dex: 'Uniswap V3', pool, router: null, routerAddress: null });
  });

  test('a 1inch tx resolves the router name even with no Swap log', async () => {
    const swap: InferredSwap = {
      wallet: '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09',
      tokenOut: '0xaaa',
      tokenIn: '0xbbb',
      amountOut: 1n,
      amountIn: 2n,
      txHash: '0xabc',
      blockNumber: 1,
    };
    const client = {
      getTransactionReceipt: async () => ({ logs: [] }),
      getTransaction: async () => ({ to: '0x111111125421cA6dc452d289314280a0f8842A65' }),
    } as any;
    const route = await enrichSwapRoute(client, swap, 1);
    assert.deepStrictEqual(route, {
      dex: 'unknown',
      pool: '0x111111125421cA6dc452d289314280a0f8842A65',
      router: '1inch',
      routerAddress: '0x111111125421cA6dc452d289314280a0f8842A65',
    });
  });

  test('an unknown router keeps the address, name stays null', async () => {
    const swap: InferredSwap = {
      wallet: '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09',
      tokenOut: '0xaaa',
      tokenIn: '0xbbb',
      amountOut: 1n,
      amountIn: 2n,
      txHash: '0xabc',
      blockNumber: 1,
    };
    const client = {
      getTransactionReceipt: async () => ({ logs: [] }),
      getTransaction: async () => ({ to: '0x0000000000000000000000000000000000000002' }),
    } as any;
    const route = await enrichSwapRoute(client, swap, 1);
    assert.strictEqual(route?.router, null);
    assert.strictEqual(route?.routerAddress, '0x0000000000000000000000000000000000000002');
  });

  test('no Swap log in the receipt means no route (stays inferred)', async () => {
    const swap: InferredSwap = {
      wallet: '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09',
      tokenOut: '0xaaa',
      tokenIn: '0xbbb',
      amountOut: 1n,
      amountIn: 2n,
      txHash: '0xabc',
      blockNumber: 1,
    };
    const client = {
      getTransactionReceipt: async () => ({ logs: [] }),
    } as any;
    assert.strictEqual(await enrichSwapRoute(client, swap), null);
  });

  test('a receipt fetch failure means no route, never throws', async () => {
    const swap: InferredSwap = {
      wallet: '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09',
      tokenOut: '0xaaa',
      tokenIn: '0xbbb',
      amountOut: 1n,
      amountIn: 2n,
      txHash: '0xabc',
      blockNumber: 1,
    };
    const client = {
      getTransactionReceipt: async () => {
        throw new Error('rpc down');
      },
    } as any;
    assert.strictEqual(await enrichSwapRoute(client, swap), null);
  });
});

describe('createEnrichQueue', () => {
  test('jobs run in order, one at a time, and a failing job never blocks the next', async () => {
    const seen: number[] = [];
    const queue = createEnrichQueue<number>(async (n) => {
      if (n === 2) throw new Error('boom');
      seen.push(n);
    });
    queue.enqueue(1);
    queue.enqueue(2);
    queue.enqueue(3);
    const deadline = Date.now() + 3000;
    while (seen.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.deepStrictEqual(seen, [1, 3]);
    assert.strictEqual(queue.pending(), 0);
  });
});
