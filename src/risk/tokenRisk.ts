// Token risk: verified | unknown | flagged. There is NO 'safe' verdict
// from heuristics: a token is 'verified' only when it is on the
// allowlist of well-known tokens below, 'flagged' only when it is on a
// denylist passed in by the caller, and 'unknown' otherwise. Unknown
// never means safe; it means the build does not know.
import { getAddress } from 'viem';

export type TokenRisk = 'verified' | 'unknown' | 'flagged';

// Canonical mainnet addresses of well-known tokens. WETH/USDC/USDT/DAI/
// WBTC are the only verified set in v1; everything else is unknown.
const VERIFIED_TOKENS = new Map<string, string>([
  ['0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', 'WETH'],
  ['0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', 'USDC'],
  ['0xdac17f958d2ee523a2206206994597c13d831ec7', 'USDT'],
  ['0x6b175474e89094c44da98b954eedeac495271d0f', 'DAI'],
  ['0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', 'WBTC'],
]);

export function verifiedTokenSymbol(token: string): string | undefined {
  try {
    return VERIFIED_TOKENS.get(getAddress(token).toLowerCase());
  } catch {
    return undefined;
  }
}

export function assessTokenRisk(
  token: string,
  flagged: ReadonlySet<string> = new Set(),
): TokenRisk {
  let normalized: string;
  try {
    normalized = getAddress(token).toLowerCase();
  } catch {
    return 'unknown';
  }
  if (flagged.has(normalized)) return 'flagged';
  if (VERIFIED_TOKENS.has(normalized)) return 'verified';
  return 'unknown';
}
