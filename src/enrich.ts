// Async enrichment worker: runs OFF the 12-second poll hot path.
// The hot path only emits raw events and saves them; this worker
// resolves token metadata (decimals/symbol/name, cached per token),
// formats amounts ("120 USDC"), and attaches pool/dex info to swap
// candidates from the transaction receipt's real Swap logs. A worker
// follow-up notify goes out only when enrichment changes the verdict
// or attaches a route; formatting alone never re-notifies. Every
// lookup is best-effort and times out fast: a slow RPC must never
// hold up the watcher.
import type { PublicClient } from 'viem';
import { assessTokenRisk, verifiedTokenSymbol } from './risk/tokenRisk.js';
import type { InferredSwap } from './swapInfer.js';
import { lookupRouter, shortRouter } from './routers.js';

// keccak("Swap(address,uint256,uint256,uint256,uint256,address)") Uniswap V2
export const SWAP_V2_TOPIC =
  '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822';
// keccak("Swap(address,address,int256,int256,uint160,uint128,int24)") Uniswap V3
export const SWAP_V3_TOPIC =
  '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67';

export interface TokenMeta {
  decimals: number | null;
  symbol: string | null;
  name: string | null;
}

const META_ABI = [
  {
    name: 'decimals',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'uint8' }],
  },
  {
    name: 'symbol',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'string' }],
  },
  {
    name: 'name',
    type: 'function',
    stateMutability: 'view',
    inputs: [],
    outputs: [{ name: '', type: 'string' }],
  },
] as const;

export function createTokenMetaCache(client: PublicClient): {
  getMeta(token: string): Promise<TokenMeta | null>;
} {
  const cache = new Map<string, TokenMeta | null>();
  async function readOne(
    token: `0x${string}`,
    functionName: 'decimals' | 'symbol' | 'name',
  ): Promise<unknown> {
    try {
      return await (client as any).readContract({
        address: token,
        abi: META_ABI,
        functionName,
        args: [],
      });
    } catch {
      return null;
    }
  }
  return {
    async getMeta(token: string): Promise<TokenMeta | null> {
      const key = token.toLowerCase();
      if (cache.has(key)) return cache.get(key) ?? null;
      const known = verifiedTokenSymbol(token);
      let meta: TokenMeta | null = null;
      try {
        const [decimals, symbol, name] = await Promise.all([
          readOne(token as `0x${string}`, 'decimals'),
          readOne(token as `0x${string}`, 'symbol'),
          readOne(token as `0x${string}`, 'name'),
        ]);
        meta = {
          decimals: typeof decimals === 'number' ? decimals : null,
          symbol: typeof symbol === 'string' ? symbol : (known ?? null),
          name: typeof name === 'string' ? name : null,
        };
      } catch {
        meta = known ? { decimals: null, symbol: known, name: null } : null;
      }
      cache.set(key, meta);
      return meta;
    },
  };
}

/** "120 USDC" when metadata resolves, else the raw integer + short token. */
export function formatTokenAmount(raw: bigint, meta: TokenMeta | null, token: string): string {
  if (meta && meta.decimals !== null && meta.symbol) {
    const divisor = 10n ** BigInt(meta.decimals);
    const whole = raw / divisor;
    const frac = raw % divisor;
    const fracStr = frac.toString().padStart(meta.decimals, '0').replace(/0+$/, '');
    const amount = fracStr ? `${whole}.${fracStr}` : `${whole}`;
    return `${amount} ${meta.symbol}`;
  }
  const short = token.length > 13 ? `${token.slice(0, 6)}...${token.slice(-4)}` : token;
  return `${raw.toString()} (raw) ${short}`;
}

export interface SwapRoute {
  dex: 'Uniswap V2' | 'Uniswap V3' | 'unknown';
  pool: string;
  /** Brand name of the router the wallet called, for example
   *  "Uniswap", "1inch", "OKX DEX", "Bitget Swap". Null when the
   *  router is not in the registry: the swap is still detected
   *  (it is inferred from the wallet's transfers), only the name
   *  is missing, and routerAddress carries the raw contract. */
  router: string | null;
  routerAddress: string | null;
}

/** Attach a pool/dex and a router to an inferred swap. The pool
 *  comes from the tx receipt's Swap logs (Uniswap V2/V3 only); the
 *  router comes from the transaction's `to` address, looked up in
 *  the named registry. Returns null when the receipt has no Swap
 *  log AND the tx has no callable router (the swap stays
 *  inferred-only, and is labeled as such). */
export async function enrichSwapRoute(
  client: PublicClient,
  swap: InferredSwap,
  chainId?: number,
): Promise<SwapRoute | null> {
  let receipt: any;
  let tx: any;
  try {
    receipt = await (client as any).getTransactionReceipt({ hash: swap.txHash as `0x${string}` });
  } catch {
    receipt = null;
  }
  try {
    tx = await (client as any).getTransaction({ hash: swap.txHash as `0x${string}` });
  } catch {
    tx = null;
  }
  const routerAddress = (tx?.to as string | null) ?? null;
  const router = routerAddress ? lookupRouter(routerAddress, chainId) : null;
  for (const log of receipt?.logs ?? []) {
    const topic0 = (log.topics?.[0] ?? '').toLowerCase();
    if (topic0 === SWAP_V2_TOPIC || topic0 === SWAP_V3_TOPIC) {
      return {
        dex: topic0 === SWAP_V2_TOPIC ? 'Uniswap V2' : 'Uniswap V3',
        pool: log.address,
        router,
        routerAddress,
      };
    }
  }
  // No Uniswap Swap log, but the wallet called a router contract:
  // the swap still happened (the transfer legs prove it), and the
  // route is whatever that contract is.
  if (routerAddress) {
    return {
      dex: 'unknown',
      pool: routerAddress,
      router,
      routerAddress,
    };
  }
  return null;
}

/** Human route label for a swap alert: the router brand when known,
 *  else the router contract short address, else "inferred" when the
 *  route could not be resolved at all. */
export function routeLabel(route: SwapRoute | null): string {
  if (!route) return 'inferred';
  if (route.router) return route.router;
  if (route.routerAddress) return `via ${shortRouter(route.routerAddress)}`;
  return 'inferred';
}

export interface EnrichedSwap {
  swap: InferredSwap;
  route: SwapRoute | null;
  tokenInRisk: ReturnType<typeof assessTokenRisk>;
  tokenOutRisk: ReturnType<typeof assessTokenRisk>;
}

export async function enrichSwap(
  client: PublicClient,
  swap: InferredSwap,
  flaggedTokens: ReadonlySet<string> = new Set(),
): Promise<EnrichedSwap> {
  const [route, tokenInRisk, tokenOutRisk] = await Promise.all([
    enrichSwapRoute(client, swap, swap.chainId),
    Promise.resolve(assessTokenRisk(swap.tokenIn, flaggedTokens)),
    Promise.resolve(assessTokenRisk(swap.tokenOut, flaggedTokens)),
  ]);
  return { swap, route, tokenInRisk, tokenOutRisk };
}

/** Tiny sequential queue: jobs run one at a time, in order, and a
 *  failing job never blocks the next one. */
export function createEnrichQueue<T>(process: (job: T) => Promise<void>): {
  enqueue(job: T): void;
  pending(): number;
} {
  const queue: T[] = [];
  let running = false;
  async function pump(): Promise<void> {
    if (running) return;
    running = true;
    try {
      while (queue.length > 0) {
        const job = queue.shift()!;
        try {
          await process(job);
        } catch (error) {
          console.error('[enrich] job failed:', error);
        }
      }
    } finally {
      running = false;
    }
  }
  return {
    enqueue(job: T): void {
      queue.push(job);
      void pump();
    },
    pending(): number {
      return queue.length;
    },
  };
}
