import { formatUnits, parseAbi, parseAbiItem, type Address, type PublicClient } from 'viem';
import { addBounded } from './boundedSet.js';
import type { NewTokenEvent } from './types.js';

const V2_FACTORY = '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f';
const V3_FACTORY = '0x1F98431c8aD98523631AE4a59f267346ea31F984';
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
const STABLES = new Set([
  '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  '0xdac17f958d2ee523a2206206994597c13d831ec7',
]);

const pairCreated = parseAbiItem(
  'event PairCreated(address indexed token0, address indexed token1, address pair, uint256 pairCount)',
);
const poolCreated = parseAbiItem(
  'event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)',
);
const reservesAbi = parseAbi([
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
]);
const balanceAbi = parseAbi(['function balanceOf(address account) view returns (uint256)']);

const OVERLAP = 5n;
const LOG_CHUNK = 100n;
type Pool = Omit<NewTokenEvent, 'liquidityUsd' | 'pairAddress'> & {
  pairAddress: Address;
  quoteToken: Address | undefined;
  quoteIndex: 0 | 1;
  logIndex: number;
};

let ethPriceCache: { expires: number; price: Promise<number> } | undefined;

function ethPrice(): Promise<number> {
  if (ethPriceCache && Date.now() < ethPriceCache.expires) return ethPriceCache.price;
  const price = (async () => {
    try {
      const response = await fetch(
        'https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd',
        { signal: AbortSignal.timeout(5_000) },
      );
      if (!response.ok) return 1700;
      const body = await response.json() as { ethereum?: { usd?: unknown } };
      const usd = body.ethereum?.usd;
      return typeof usd === 'number' && Number.isFinite(usd) && usd > 0 ? usd : 1700;
    } catch {
      return 1700;
    }
  })();
  ethPriceCache = { expires: Date.now() + 60_000, price };
  return price;
}

function isQuoteToken(token: Address): boolean {
  const key = token.toLowerCase();
  return key === WETH || STABLES.has(key);
}

async function getPools(client: PublicClient, fromBlock: bigint, toBlock: bigint): Promise<Pool[]> {
  const [pairs, pools] = await Promise.all([
    client.getLogs({ address: V2_FACTORY, event: pairCreated, fromBlock, toBlock, strict: true }),
    client.getLogs({ address: V3_FACTORY, event: poolCreated, fromBlock, toBlock, strict: true }),
  ]);
  const results: Pool[] = [];

  for (const log of [...pairs, ...pools]) {
    const { args } = log;
    const { token0, token1 } = args;
    const quote0 = isQuoteToken(token0);
    const quote1 = isQuoteToken(token1);
    if (quote0 && quote1) continue;
    const isV2 = 'pair' in args;
    results.push({
      tokenAddress: quote0 ? token1 : token0,
      pairAddress: isV2 ? args.pair : args.pool,
      pairType: isV2 ? 'V2' : 'V3',
      quoteToken: quote0 ? token0 : quote1 ? token1 : undefined,
      quoteIndex: quote0 ? 0 : 1,
      blockNumber: log.blockNumber,
      txHash: log.transactionHash,
      logIndex: log.logIndex,
    });
  }

  return results.sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
    return a.logIndex - b.logIndex;
  });
}

async function toEvent(client: PublicClient, pool: Pool): Promise<NewTokenEvent> {
  const { quoteToken, quoteIndex, logIndex: _logIndex, ...event } = pool;
  let liquidityUsd: number | null = null;
  if (quoteToken) {
    try {
      const balance = event.pairType === 'V2'
        ? (await client.readContract({
            address: event.pairAddress, abi: reservesAbi, functionName: 'getReserves',
          }))[quoteIndex]
        : await client.readContract({
            address: quoteToken, abi: balanceAbi, functionName: 'balanceOf', args: [event.pairAddress],
          });
      const isWeth = quoteToken.toLowerCase() === WETH;
      liquidityUsd = Number(formatUnits(balance, isWeth ? 18 : 6)) * (isWeth ? await ethPrice() : 1);
    } catch {
      // Discovery still matters when a pool cannot be priced.
    }
  }
  return { ...event, liquidityUsd };
}

export async function fetchRecentPairs(
  client: PublicClient, fromBlock: bigint, limit = Infinity,
): Promise<NewTokenEvent[]> {
  const events: NewTokenEvent[] = [];
  if (limit <= 0) return events;
  const seen = new Set<string>();

  for (let end = await client.getBlockNumber(); end >= fromBlock;) {
    const start = end - fromBlock >= LOG_CHUNK ? end - LOG_CHUNK + 1n : fromBlock;
    const pools = await getPools(client, start, end);
    for (const pool of pools.reverse()) {
      const key = pool.tokenAddress.toLowerCase();
      if (seen.has(key)) continue;
      events.push(await toEvent(client, pool));
      seen.add(key);
      if (events.length >= limit) return events;
    }
    end = start - 1n;
  }
  return events;
}

export function startListener(opts: {
  client: PublicClient;
  fallbackClient?: PublicClient;
  minLiquidityUsd: number;
  onToken: (e: NewTokenEvent) => void | Promise<void>;
  pollIntervalMs?: number;
}): { stop: () => void } {
  const interval = opts.pollIntervalMs ?? 15_000;
  const seen = new Set<string>();
  let client = opts.client;
  let nextBlock: bigint | undefined;
  let failures = 0;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function poll() {
    try {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      const cursor = nextBlock ?? head;
      let start = cursor > OVERLAP ? cursor - OVERLAP : 0n;
      nextBlock ??= start;
      while (!stopped && start <= head) {
        const end = head - start >= LOG_CHUNK ? start + LOG_CHUNK - 1n : head;
        const pools = await getPools(client, start, end);
        for (const pool of pools) {
          if (stopped) return;
          const key = pool.tokenAddress.toLowerCase();
          if (seen.has(key)) continue;
          const event = await toEvent(client, pool);
          if (stopped) return;
          if (event.liquidityUsd !== null && event.liquidityUsd < opts.minLiquidityUsd) continue;
          try {
            await opts.onToken(event);
            addBounded(seen, key);
          } catch (error) {
            console.warn('[listener] Token callback failed', key, error);
          }
        }
        start = end + 1n;
        if (start > nextBlock) nextBlock = start;
      }
      failures = 0;
    } catch (error) {
      failures++;
      console.warn('[listener] Poll failed', error);
      if (opts.fallbackClient && failures % 2 === 0) {
        client = client === opts.client ? opts.fallbackClient : opts.client;
      }
    } finally {
      if (!stopped) timer = setTimeout(poll, interval * 2 ** Math.min(failures, 4));
    }
  }

  void poll();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
