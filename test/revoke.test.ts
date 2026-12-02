import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  revokeErc20Calldata,
  revokeErc721Calldata,
  revokeCalldataText,
  APPROVE_SELECTOR,
  SET_APPROVAL_FOR_ALL_SELECTOR,
} from '../src/revoke.js';

const SPENDER = '0x1111111111111111111111111111111111111111';

describe('revoke calldata (text only, never executed)', () => {
  test('selectors are the known function selectors', () => {
    assert.strictEqual(APPROVE_SELECTOR, '0x095ea7b3');
    assert.strictEqual(SET_APPROVAL_FOR_ALL_SELECTOR, '0xa22cb465');
  });

  test('ERC-20 revoke is approve(spender, 0)', () => {
    // ABI encoding: selector + 32-byte left-padded address (12 zero
    // bytes + 20 address bytes) + 32-byte zero value.
    assert.strictEqual(
      revokeErc20Calldata(SPENDER),
      `0x095ea7b3${'00'.repeat(12)}${'11'.repeat(20)}${'00'.repeat(32)}`,
    );
  });

  test('ERC-721 revoke is setApprovalForAll(operator, false)', () => {
    assert.strictEqual(
      revokeErc721Calldata(SPENDER),
      `0xa22cb465${'00'.repeat(12)}${'11'.repeat(20)}${'00'.repeat(32)}`,
    );
  });

  test('revoke text names wallet, token, spender and the calldata', () => {
    const text = revokeCalldataText(
      '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09',
      '0xdAC17F958D2ee523a2206206994597C13D831ec7',
      SPENDER,
      'erc20',
    );
    assert.ok(text.includes('0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09'));
    assert.ok(text.includes('0xdAC17F958D2ee523a2206206994597C13D831ec7'));
    assert.ok(text.includes(SPENDER));
    assert.ok(text.includes('0x095ea7b3'));
  });
});
