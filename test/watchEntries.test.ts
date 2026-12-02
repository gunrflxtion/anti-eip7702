import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseWatchEntries, entryAddresses, findWatchEntry } from '../src/watchEntries.js';

const A = '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09';
const B = '0x2222222222222222222222222222222222222222';

describe('parseWatchEntries', () => {
  test('parses addr:owner:chatId entries', () => {
    const out = parseWatchEntries(`${A}:alice:123456789,${B}:bob:987654321`);
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].address, A);
    assert.strictEqual(out[0].owner, 'alice');
    assert.strictEqual(out[0].chatId, '123456789');
    assert.strictEqual(out[1].owner, 'bob');
  });

  test('plain address stays valid (backward compat)', () => {
    const out = parseWatchEntries(`${A}, ${B}`);
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0].owner, undefined);
    assert.strictEqual(out[0].chatId, undefined);
    assert.deepStrictEqual(entryAddresses(out), [A, B]);
  });

  test('addr:owner without chatId keeps the owner', () => {
    const out = parseWatchEntries(`${A}:alice`);
    assert.strictEqual(out[0].owner, 'alice');
    assert.strictEqual(out[0].chatId, undefined);
  });

  test('invalid entries are skipped, duplicates collapse', () => {
    const out = parseWatchEntries(`${A}, not-an-address, ${A.toLowerCase()}:alice:1`);
    assert.strictEqual(out.length, 1);
    assert.strictEqual(out[0].address, A);
  });

  test('returns [] for undefined or empty', () => {
    assert.deepStrictEqual(parseWatchEntries(undefined), []);
    assert.deepStrictEqual(parseWatchEntries(''), []);
  });

  test('findWatchEntry matches case-insensitively', () => {
    const entries = parseWatchEntries(`${A}:alice:123`);
    assert.strictEqual(findWatchEntry(entries, A.toLowerCase())?.owner, 'alice');
    assert.strictEqual(findWatchEntry(entries, B), undefined);
  });
});
