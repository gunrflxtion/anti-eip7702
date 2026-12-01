# Listener and simulator

## Public functions

- `src/listener.ts` exports `startListener({ client, fallbackClient, minLiquidityUsd, onToken, pollIntervalMs })`. It polls the Ethereum mainnet Uniswap V2 and V3 factories every 15 seconds by default. It starts five blocks behind the head and rereads five processed blocks on subsequent polls. Successful callback deliveries are deduplicated by token address for the life of the listener. Poll errors trigger exponential backoff and a switch to the optional fallback after two consecutive failures. Call the returned `stop()` during shutdown.
- `fetchRecentPairs(client, fromBlock, limit?)` scans from the current head down to the inclusive lower bound in 100-block batches. It returns the newest event per token, newest first, without the live minimum-liquidity filter. Its dedupe state is local to the backfill call. RPC failures fetching the head or logs reject the backfill so the caller can retry.
- `src/simulator.ts` exports `simulateTrade(client, tokenAddress, { ethAmount }?)`. It returns a `SimResult` for two read-only quotes, using the buy output as the sell input. The default buy size is 0.01 ETH. Outputs are decimal strings in base units. It prefers a V2 WETH pair and otherwise checks the V3 100, 500, 3000, and 10000 fee tiers, choosing the pool with the most active liquidity. The V3 path uses Uniswap's documented Ethereum mainnet QuoterV2 address, `0x61fFE014bA17989E743c5F6cB21bF9697530B21e`. [Uniswap V3 Ethereum deployments](https://developers.uniswap.org/docs/protocols/v3/deployments/v3-ethereum-deployments)

## Liquidity and tax assumptions

- Liquidity estimates use the latest quote-side balance, valued in USD. V2 uses the quote reserve and V3 uses the quote token's `balanceOf(pool)`. WETH uses CoinGecko ETH/USD, cached for 60 seconds with a $1,700 fallback. USDC and USDT use six decimals and a $1 price. Pools containing two known quote tokens are skipped. If neither asset is a known quote token, the listener chooses token0 and emits with unknown liquidity.
- The liquidity threshold applies only to known estimates, including zero. A low estimate may be reconsidered while the event is still in the overlap window. Estimates measure one side of the pool. V3 balances can include liquidity outside the active price range.
- Tax percentages are quote shortfalls relative to spot. The spot reference is the reserve ratio in V2 and the squared `sqrtPriceX96` scaled by `2^192` in V3. Shortfalls include LP fees and price impact. The two calls quote against live state independently. The V2 router quote does not invoke transfer logic, and the V3 Quoter uses its own callback. Treat a successful sell quote as routing evidence and use independent token checks for transfer restrictions or actual transfer taxes.
- A recognized sell revert sets `sellReverted` and reports 100% sell tax. A transport failure leaves the sell tax unknown and populates `error`. Buy information survives either kind of sell failure.

## USDC smoke test

`test/simulator.test.ts` checks both mainnet quote directions and expects each spot shortfall to be below 1%. It uses the RPC endpoints from `.env.example` by default. Set `RPC_URL` and `RPC_URL_FALLBACK` in the shell to override them.

```sh
node --import tsx --test test/simulator.test.ts
```

TypeScript checking passed, as did mocked checks for a V2 sell revert, a V3 round trip, and listener backfill deduplication and unknown liquidity. The live test could not complete in this workspace because HTTP requests to both default RPCs failed.

## Integration

Supply Ethereum mainnet viem public clients and pass the configured minimum liquidity to the listener. Backfill and live delivery can overlap, so pass both through the same address-keyed audit path. The listener can discover stable-quoted pools while the simulator only looks for direct WETH routes. Awaited token callbacks run serially, so long audit jobs will delay subsequent polling. The listener's deduplication and cursor are in-memory and reset at restart.
