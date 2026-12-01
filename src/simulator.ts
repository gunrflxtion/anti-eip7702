import {
  BaseError, ContractFunctionRevertedError, decodeFunctionResult, encodeFunctionData,
  getAddress, isAddress, parseAbi, parseEther, zeroAddress, type Address, type PublicClient,
} from 'viem';
import type { SimResult } from './types.js';
import { redactUrls } from './redact.js';

const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
const V2_FACTORY = '0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f';
const V2_ROUTER = '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D';
const V3_FACTORY = '0x1F98431c8aD98523631AE4a59f267346ea31F984';
const V3_QUOTER = '0x61fFE014bA17989E743c5F6cB21bF9697530B21e';

const v2FactoryAbi = parseAbi([
  'function getPair(address tokenA, address tokenB) view returns (address pair)',
]);
const pairAbi = parseAbi([
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
]);
const routerAbi = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
]);
const v3FactoryAbi = parseAbi([
  'function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)',
]);
const poolAbi = parseAbi([
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
]);
const quoterAbi = parseAbi([
  'struct QuoteExactInputSingleParams { address tokenIn; address tokenOut; uint256 amountIn; uint24 fee; uint160 sqrtPriceLimitX96; }',
  'function quoteExactInputSingle(QuoteExactInputSingleParams params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
]);

const V3_FEES = [100, 500, 3000, 10000];
const Q192 = 1n << 192n;

type Route = {
  tokenOutPerWeth: { numerator: bigint; denominator: bigint };
  quote: (tokenIn: Address, tokenOut: Address, amountIn: bigint) => Promise<bigint>;
};

async function findRoute(client: PublicClient, token: Address): Promise<Route | undefined> {
  const wethIsToken0 = WETH.toLowerCase() < token.toLowerCase();
  const pair = await client.readContract({
    address: V2_FACTORY, abi: v2FactoryAbi, functionName: 'getPair', args: [WETH, token],
  });
  if (pair !== zeroAddress) {
    const [reserve0, reserve1] = await client.readContract({
      address: pair, abi: pairAbi, functionName: 'getReserves',
    });
    return {
      tokenOutPerWeth: wethIsToken0
        ? { numerator: reserve1, denominator: reserve0 }
        : { numerator: reserve0, denominator: reserve1 },
      async quote(tokenIn, tokenOut, amountIn) {
        const amounts = await client.readContract({
          address: V2_ROUTER, abi: routerAbi, functionName: 'getAmountsOut',
          args: [amountIn, [tokenIn, tokenOut]],
        });
        if (amounts.length !== 2) throw new Error('unexpected V2 quote length');
        return amounts[1];
      },
    };
  }

  const pools = await Promise.all(V3_FEES.map(async fee => {
    const address = await client.readContract({
      address: V3_FACTORY, abi: v3FactoryAbi, functionName: 'getPool', args: [WETH, token, fee],
    });
    if (address === zeroAddress) return undefined;
    const liquidity = await client.readContract({
      address, abi: poolAbi, functionName: 'liquidity',
    });
    return { address, fee, liquidity };
  }));
  let bestPool: (typeof pools)[number];
  for (const pool of pools) {
    if (pool && (!bestPool || pool.liquidity > bestPool.liquidity)) bestPool = pool;
  }
  if (!bestPool) return undefined;

  const { address, fee } = bestPool;
  const [sqrtPriceX96] = await client.readContract({ address, abi: poolAbi, functionName: 'slot0' });
  // Squaring sqrtPriceX96 gives token1 per token0 with 192 fractional bits.
  const priceX192 = sqrtPriceX96 ** 2n;
  return {
    tokenOutPerWeth: wethIsToken0
      ? { numerator: priceX192, denominator: Q192 }
      : { numerator: Q192, denominator: priceX192 },
    async quote(tokenIn, tokenOut, amountIn) {
      const data = encodeFunctionData({
        abi: quoterAbi,
        functionName: 'quoteExactInputSingle',
        args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
      });
      const response = await client.call({ to: V3_QUOTER, data });
      if (!response.data) throw new Error('empty V3 quote response');
      const [amountOut] = decodeFunctionResult({
        abi: quoterAbi, functionName: 'quoteExactInputSingle', data: response.data,
      });
      return amountOut;
    },
  };
}

function quoteShortfallPct(
  output: bigint, input: bigint, numerator: bigint, denominator: bigint,
): number | null {
  if (numerator === 0n || denominator === 0n) return null;
  // Compare against the spot quote as a fraction to avoid rounding small token amounts.
  const expected = input * numerator;
  const actual = output * denominator;
  if (actual >= expected) return 0;
  return Number((expected - actual) * 10_000n / expected) / 100;
}

function isRevert(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const reverted = (cause: unknown) => cause instanceof ContractFunctionRevertedError ||
    (cause instanceof Error && /\brevert(?:ed)?\b/i.test(
      cause instanceof BaseError ? cause.shortMessage : cause.message,
    ));
  return error instanceof BaseError ? Boolean(error.walk(reverted)) : reverted(error);
}

export async function simulateTrade(
  client: PublicClient, tokenAddress: string, opts?: { ethAmount?: string },
): Promise<SimResult> {
  const result: SimResult = {
    buyOk: false,
    sellOk: false,
    buyTaxPct: null,
    sellTaxPct: null,
    sellReverted: false,
    buyAmountOut: null,
    sellAmountOut: null,
  };
  try {
    if (!isAddress(tokenAddress, { strict: false })) throw new Error('invalid token address');
    const token = getAddress(tokenAddress.toLowerCase());
    const ethAmount = parseEther(opts?.ethAmount ?? '0.01');
    if (ethAmount <= 0n) throw new Error('ethAmount must be positive');

    const route = token === WETH ? undefined : await findRoute(client, token);
    if (!route) return { ...result, error: 'no liquidity pair found' };
    const { numerator, denominator } = route.tokenOutPerWeth;

    const bought = await route.quote(WETH, token, ethAmount);
    result.buyAmountOut = bought.toString();
    result.buyTaxPct = quoteShortfallPct(bought, ethAmount, numerator, denominator);
    if (bought === 0n) return { ...result, error: 'buy quote returned zero' };
    result.buyOk = true;

    try {
      const sold = await route.quote(token, WETH, bought);
      result.sellAmountOut = sold.toString();
      result.sellTaxPct = quoteShortfallPct(sold, bought, denominator, numerator);
      result.sellOk = sold > 0n;
      if (!result.sellOk) result.error = 'sell quote returned zero';
    } catch (error) {
      if (isRevert(error)) {
        result.sellReverted = true;
        result.sellTaxPct = 100;
      }
      throw error;
    }
  } catch (error) {
    // The raw message can contain the RPC URL with its API key (viem
    // includes it in failed-request errors). sim.error is stored in the
    // audit and broadcast over the live feed, so strip URLs here.
    result.error = redactUrls(error instanceof Error ? error.message : String(error));
  }
  return result;
}
