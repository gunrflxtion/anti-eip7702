// Chain registry: every EVM chain where Uniswap is deployed for
// swapping (Uniswap Developers "Supported Chains", read 2 Dec 2026).
// Solana is NOT here: it is not EVM, and this watcher reads EVM
// logs. RPCs were verified live from this machine on 2 Dec 2026
// (eth_blockNumber): publicnode 200 for 10 chains, drpc 200 for
// the rest. BSC answers 429 on both free tiers right now (rate
// limit, transient); the client retries, and the watcher logs a
// warning instead of crashing when a chain is unreachable.
// The logs RPC is drpc on every chain: publicnode rejects
// address-less eth_getLogs, and the transfer-in query has no
// address field (it filters by topic). drpc allows 100-block
// ranges, which is all the watcher and the history scan use.
import { defineChain, type Chain } from 'viem';

export interface ChainConfig {
  chainId: number;
  slug: string;
  name: string;
  /** Primary RPC for reads (block number, contracts, tx). */
  rpc: string;
  /** RPC for eth_getLogs (drpc on every chain). */
  logsRpc: string;
  /** viem chain object (read-only calls only; native currency is
   *  a display label here, never used to format a value). */
  chain: Chain;
}

function entry(
  chainId: number,
  slug: string,
  name: string,
  rpc: string,
  logsRpc: string,
): ChainConfig {
  return {
    chainId,
    slug,
    name,
    rpc,
    logsRpc,
    chain: defineChain({
      id: chainId,
      name,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [rpc] } },
    }),
  };
}

export const CHAINS: ChainConfig[] = [
  entry(1, 'ethereum', 'Ethereum', 'https://ethereum.publicnode.com', 'https://eth.drpc.org'),
  entry(10, 'optimism', 'Optimism', 'https://optimism.publicnode.com', 'https://optimism.drpc.org'),
  entry(56, 'bnb', 'BNB Smart Chain', 'https://bsc-dataseed.binance.org', 'https://bsc.drpc.org'),
  entry(130, 'unichain', 'Unichain', 'https://unichain.publicnode.com', 'https://unichain.drpc.org'),
  entry(137, 'polygon', 'Polygon', 'https://polygon-bor.publicnode.com', 'https://polygon.drpc.org'),
  entry(143, 'monad', 'Monad', 'https://monad.drpc.org', 'https://monad.drpc.org'),
  entry(196, 'xlayer', 'X Layer', 'https://xlayer.drpc.org', 'https://xlayer.drpc.org'),
  entry(324, 'zksync', 'ZKsync', 'https://zksync.drpc.org', 'https://zksync.drpc.org'),
  entry(480, 'worldchain', 'World Chain', 'https://worldchain.drpc.org', 'https://worldchain.drpc.org'),
  entry(1868, 'soneium', 'Soneium', 'https://soneium.publicnode.com', 'https://soneium.drpc.org'),
  entry(4217, 'tempo', 'Tempo', 'https://tempo.drpc.org', 'https://tempo.drpc.org'),
  entry(4326, 'megaeth', 'MegaETH', 'https://megaeth.drpc.org', 'https://megaeth.drpc.org'),
  entry(4663, 'robinhood', 'Robinhood Chain', 'https://robinhood.drpc.org', 'https://robinhood.drpc.org'),
  entry(5042, 'arc', 'Arc', 'https://arc.drpc.org', 'https://arc.drpc.org'),
  entry(8453, 'base', 'Base', 'https://base.publicnode.com', 'https://base.drpc.org'),
  entry(42161, 'arbitrum', 'Arbitrum', 'https://arbitrum.publicnode.com', 'https://arbitrum.drpc.org'),
  entry(42220, 'celo', 'Celo', 'https://celo.publicnode.com', 'https://celo.drpc.org'),
  entry(43114, 'avalanche', 'Avalanche', 'https://avalanche-c-chain.publicnode.com', 'https://avalanche.drpc.org'),
  entry(57073, 'ink', 'Ink', 'https://ink.drpc.org', 'https://ink.drpc.org'),
  entry(59144, 'linea', 'Linea', 'https://linea.publicnode.com', 'https://linea.drpc.org'),
  entry(99901, 'elysium', 'Elysium', 'https://elysium.drpc.org', 'https://elysium.drpc.org'),
  entry(7777777, 'zora', 'Zora', 'https://zora.drpc.org', 'https://zora.drpc.org'),
];

export function chainBySlug(slug: string): ChainConfig | undefined {
  return CHAINS.find((c) => c.slug === slug.toLowerCase());
}

export function chainById(chainId: number): ChainConfig | undefined {
  return CHAINS.find((c) => c.chainId === chainId);
}

/** Parse the CHAINS env value: comma-separated slugs or chain ids,
 *  for example "ethereum,base,42161". Empty or unset means all 22.
 *  Unknown entries are skipped with a warning, never fatal. */
export function parseChainSelection(raw: string | undefined): ChainConfig[] {
  if (!raw || !raw.trim()) return [...CHAINS];
  const out: ChainConfig[] = [];
  for (const part of raw.split(',')) {
    const token = part.trim().toLowerCase();
    if (!token) continue;
    const bySlug = chainBySlug(token);
    if (bySlug) {
      if (!out.includes(bySlug)) out.push(bySlug);
      continue;
    }
    const id = Number(token);
    const byId = Number.isInteger(id) ? chainById(id) : undefined;
    if (byId) {
      if (!out.includes(byId)) out.push(byId);
      continue;
    }
    console.warn(`[chains] unknown chain in CHAINS, skipping: ${part.trim()}`);
  }
  return out.length > 0 ? out : [...CHAINS];
}

/** Per-chain RPC override from the environment: RPC_<SLUG>, for
 *  example RPC_BASE=https://... . Returns the config with the
 *  override applied, or the config unchanged. */
export function applyRpcOverride(config: ChainConfig): ChainConfig {
  const override = process.env[`RPC_${config.slug.toUpperCase()}`];
  if (!override) return config;
  return { ...config, rpc: override, chain: defineChain({
    id: config.chainId,
    name: config.name,
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [override] } },
  }) };
}
