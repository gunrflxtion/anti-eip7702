import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { inferSwapFromTransfers, type TransferLeg } from '../src/swapInfer.js';

const WALLET = '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09';
const ROUTER = '0x1111111111111111111111111111111111111111';
const TOKEN_A = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const TOKEN_B = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';

function leg(over: Partial<TransferLeg>): TransferLeg {
  return {
    token: TOKEN_A,
    from: WALLET,
    to: ROUTER,
    amount: 100n,
    txHash: '0xabc',
    blockNumber: 1,
    ...over,
  };
}

describe('swap inference (own transfers, same tx)', () => {
  test('A out + B in, same tx => swap', () => {
    const swap = inferSwapFromTransfers(WALLET, [
      leg({ token: TOKEN_A, from: WALLET, to: ROUTER, amount: 120n }),
      leg({ token: TOKEN_B, from: ROUTER, to: WALLET, amount: 1n }),
    ]);
    assert.ok(swap);
    assert.strictEqual(swap.tokenOut, TOKEN_A);
    assert.strictEqual(swap.tokenIn, TOKEN_B);
    assert.strictEqual(swap.amountOut, 120n);
    assert.strictEqual(swap.txHash, '0xabc');
  });

  test('only an out-leg => no swap', () => {
    assert.strictEqual(
      inferSwapFromTransfers(WALLET, [leg({})]),
      null,
    );
  });

  test('same token out and in => no swap', () => {
    assert.strictEqual(
      inferSwapFromTransfers(WALLET, [
        leg({}),
        leg({ token: TOKEN_A, from: ROUTER, to: WALLET }),
      ]),
      null,
    );
  });

  test('out and in in different txs => no swap', () => {
    assert.strictEqual(
      inferSwapFromTransfers(WALLET, [
        leg({ txHash: '0xaaa' }),
        leg({ token: TOKEN_B, from: ROUTER, to: WALLET, txHash: '0xbbb' }),
      ]),
      null,
    );
  });

  test('empty legs => no swap', () => {
    assert.strictEqual(inferSwapFromTransfers(WALLET, []), null);
  });
});
