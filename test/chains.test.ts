import { test, describe } from 'node:test';
import assert from 'node:assert';
import {
  CHAINS,
  chainBySlug,
  chainById,
  parseChainSelection,
  applyRpcOverride,
} from '../src/chains.js';

describe('chain registry', () => {
  test('all 22 Uniswap EVM chains are present, ids and slugs unique', () => {
    assert.strictEqual(CHAINS.length, 22);
    const ids = new Set(CHAINS.map((c) => c.chainId));
    const slugs = new Set(CHAINS.map((c) => c.slug));
    assert.strictEqual(ids.size, 22);
    assert.strictEqual(slugs.size, 22);
    assert.ok(chainById(1)?.slug === 'ethereum');
    assert.ok(chainById(8453)?.slug === 'base');
    assert.ok(chainBySlug('arbitrum')?.chainId === 42161);
    assert.ok(chainBySlug('zora')?.chainId === 7777777);
  });

  test('every chain has an rpc and a logs rpc', () => {
    for (const c of CHAINS) {
      assert.ok(c.rpc.startsWith('https://'), `${c.slug} rpc`);
      assert.ok(c.logsRpc.startsWith('https://'), `${c.slug} logsRpc`);
      assert.ok(c.logsRpc.includes('drpc.org'), `${c.slug} logs go through drpc`);
    }
  });

  test('parseChainSelection: empty means all, slugs and ids both work', () => {
    assert.strictEqual(parseChainSelection(undefined).length, 22);
    assert.strictEqual(parseChainSelection('').length, 22);
    const two = parseChainSelection('ethereum,base,42161');
    assert.deepStrictEqual(
      two.map((c) => c.slug),
      ['ethereum', 'base', 'arbitrum'],
    );
    // Unknown entries are skipped, never fatal.
    assert.strictEqual(parseChainSelection('nope,base').length, 1);
    assert.strictEqual(parseChainSelection('nope').length, 22);
  });

  test('applyRpcOverride: RPC_<SLUG> replaces the rpc only', () => {
    process.env.RPC_BASE = 'https://base.example.com';
    try {
      const base = chainBySlug('base')!;
      const over = applyRpcOverride(base);
      assert.strictEqual(over.rpc, 'https://base.example.com');
      assert.strictEqual(over.logsRpc, base.logsRpc);
      assert.strictEqual(over.chainId, 8453);
    } finally {
      delete process.env.RPC_BASE;
    }
    const base = chainBySlug('base')!;
    assert.strictEqual(applyRpcOverride(base).rpc, base.rpc);
  });
});
