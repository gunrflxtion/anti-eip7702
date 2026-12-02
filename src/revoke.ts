// Revoke helpers: TEXT ONLY. These build the calldata a user pastes
// into their own wallet to revoke an approval. Nothing here signs,
// sends, or executes anything. The user revokes as soon as possible,
// from their own wallet, by hand.
import { getAddress } from 'viem';

// approve(address,uint256) selector, verified with cast.
export const APPROVE_SELECTOR = '0x095ea7b3';
// setApprovalForAll(address,bool) selector, verified with cast.
export const SET_APPROVAL_FOR_ALL_SELECTOR = '0xa22cb465';

function paddedAddress(address: string): string {
  return getAddress(address).slice(2).toLowerCase().padStart(64, '0');
}

function paddedUint256(value: bigint): string {
  return value.toString(16).padStart(64, '0');
}

/** Calldata for approve(spender, 0): revokes an ERC-20 allowance. */
export function revokeErc20Calldata(spender: string): string {
  return `${APPROVE_SELECTOR}${paddedAddress(spender)}${paddedUint256(0n)}`;
}

/** Calldata for setApprovalForAll(operator, false): revokes an
 *  ERC-721 / ERC-1155 operator approval. */
export function revokeErc721Calldata(operator: string): string {
  return `${SET_APPROVAL_FOR_ALL_SELECTOR}${paddedAddress(operator)}${paddedUint256(0n)}`;
}

export type RevokeKind = 'erc20' | 'erc721-all';

/** One short human line: what to revoke, where, and the exact calldata
 *  to paste. The token contract is the `to` address of the transaction. */
export function revokeCalldataText(
  wallet: string,
  token: string,
  spender: string,
  kind: RevokeKind,
): string {
  const calldata =
    kind === 'erc20' ? revokeErc20Calldata(spender) : revokeErc721Calldata(spender);
  const fn =
    kind === 'erc20' ? 'approve(spender, 0)' : 'setApprovalForAll(operator, false)';
  return (
    `Revoke now from ${wallet}: send a transaction to token ${token} ` +
    `calling ${fn} with spender/operator ${spender}. ` +
    `Calldata (paste into your wallet's data field, to = token address): ${calldata}`
  );
}
