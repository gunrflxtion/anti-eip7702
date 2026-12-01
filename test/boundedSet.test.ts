// Tests for the bounded-set helper (A-02): long-lived dedup sets must
// stop growing once they hit the cap, evicting the oldest entry first.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { addBounded, setBounded, DEFAULT_BOUND } from '../src/boundedSet.js';

describe('addBounded', () => {
  test('evicts the oldest entry once the cap is hit', () => {
    const set = new Set<string>();
    addBounded(set, 'a', 3);
    addBounded(set, 'b', 3);
    addBounded(set, 'c', 3);
    assert.strictEqual(set.size, 3);
    addBounded(set, 'd', 3);
    assert.strictEqual(set.size, 3);
    assert.ok(!set.has('a'), 'oldest entry evicted');
    assert.ok(set.has('b') && set.has('c') && set.has('d'));
  });

  test('re-adding an existing value is a no-op and does not evict', () => {
    const set = new Set<string>(['a', 'b', 'c']);
    addBounded(set, 'b', 3);
    assert.strictEqual(set.size, 3);
    assert.ok(set.has('a') && set.has('b') && set.has('c'));
  });

  test('default bound is 10000', () => {
    assert.strictEqual(DEFAULT_BOUND, 10_000);
    const set = new Set<number>();
    for (let i = 0; i < 10_001; i++) addBounded(set, i);
    assert.strictEqual(set.size, 10_000);
    assert.ok(!set.has(0));
    assert.ok(set.has(10_000));
  });
});

describe('setBounded', () => {
  test('evicts the oldest key once the cap is hit, updates in place otherwise', () => {
    const map = new Map<string, number>();
    setBounded(map, 'a', 1, 2);
    setBounded(map, 'b', 2, 2);
    setBounded(map, 'c', 3, 2);
    assert.strictEqual(map.size, 2);
    assert.ok(!map.has('a'));
    assert.strictEqual(map.get('c'), 3);
    setBounded(map, 'b', 20, 2);
    assert.strictEqual(map.size, 2);
    assert.strictEqual(map.get('b'), 20);
  });
});
