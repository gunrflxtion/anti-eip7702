// ANTI EIP-7702 — entry point.
// Wires: Uniswap listener (new pools) -> audit engine -> JSON store ->
// dashboard server (live feed over SSE + on-demand audits), plus the
// EIP-7702 delegation watcher (live alert feed + on-demand checks).
// No real funds anywhere: every check is a read-only eth_call.
import { createPublicClient, http, fallback } from 'viem';
import { mainnet } from 'viem/chains';
import { loadEnv } from './env.js';
import { startListener, fetchRecentPairs } from './listener.js';
import { runAudit } from './engine.js';
import { createServer, broadcast, broadcastAlert, getListenHost } from './server.js';
import { createDelegationWatcher } from './eip7702Alert.js';
import { onAlert as routerOnAlert } from './agents/router.js';
import {
  buildNotifiersFromEnv,
  buildNotifyOptionsFromEnv,
  notifyAll,
  alertToNotifyEvent,
  decisionToNotifyEvent,
} from './notify/index.js';

loadEnv();

// Agents mode is opt-in: MODE=agents fans every EIP-7702 alert out to
// the registered wallet agents. The default engine mode behaves
// exactly as before.
const MODE = process.env.MODE === 'agents' ? 'agents' : 'engine';

const RPC_URL = process.env.RPC_URL ?? 'https://ethereum.publicnode.com';
const RPC_URL_FALLBACK = process.env.RPC_URL_FALLBACK ?? 'https://eth.drpc.org';
const PORT = Number(process.env.PORT ?? 3000);
const _minLiquidity = Number(process.env.MIN_LIQUIDITY_USD ?? 1000);
const MIN_LIQUIDITY_USD =
  Number.isFinite(_minLiquidity) && _minLiquidity >= 0 ? _minLiquidity : 1000;
const BACKFILL_BLOCKS = 500n;
const BACKFILL_MAX = 5;

const client = createPublicClient({
  chain: mainnet,
  transport: fallback([http(RPC_URL), http(RPC_URL_FALLBACK)]),
});

async function main(): Promise<void> {
  const server = createServer();
  server.on('error', (err) => {
    console.error(`Failed to start server on port ${PORT}: ${err.message}`);
    process.exit(1);
  });
  server.listen(PORT, getListenHost(), () => {
    console.log(`ANTI EIP-7702 dashboard: http://localhost:${PORT}`);
  });

  // Optional notification channels (Telegram, Discord, generic
  // webhook). The dashboard feed and the console log are always on;
  // these only activate when their env vars are set.
  const notifiers = buildNotifiersFromEnv();
  const notifyOptions = buildNotifyOptionsFromEnv();
  console.log(
    `[notify] active channels: ${notifiers.length > 0 ? notifiers.map((n) => n.name).join(', ') : 'dashboard + console only'}, min level ${notifyOptions.minLevel ?? 'low'}${(notifyOptions.cooldownMs ?? 0) > 0 ? `, cooldown ${notifyOptions.cooldownMs}ms` : ''}`,
  );

  // Backfill a few recent pools so the feed is not empty at startup.
  try {
    const head = await client.getBlockNumber();
    const recent = await fetchRecentPairs(client, head - BACKFILL_BLOCKS, 10);
    const inScope = recent.filter(
      (e) => e.liquidityUsd === null || e.liquidityUsd >= MIN_LIQUIDITY_USD,
    );
    for (const event of inScope.slice(0, BACKFILL_MAX)) {
      try {
        const audit = await runAudit(
          client,
          {
            tokenAddress: event.tokenAddress,
            pairAddress: event.pairAddress,
            pairType: event.pairType,
            liquidityUsd: event.liquidityUsd,
          },
          'listener',
        );
        broadcast(audit);
        console.log(`[backfill] [${audit.verdict}] ${audit.symbol ?? audit.address} score ${audit.score}`);
      } catch (error) {
        console.error(`[backfill] audit failed for ${event.tokenAddress}:`, error);
      }
    }
  } catch (error) {
    console.error('[backfill] failed, continuing with live events only:', error);
  }

  const { stop } = startListener({
    client,
    minLiquidityUsd: MIN_LIQUIDITY_USD,
    onToken: async (event) => {
      try {
        const audit = await runAudit(
          client,
          {
            tokenAddress: event.tokenAddress,
            pairAddress: event.pairAddress,
            pairType: event.pairType,
            liquidityUsd: event.liquidityUsd,
          },
          'listener',
        );
        broadcast(audit);
        console.log(`[${audit.verdict}] ${audit.symbol ?? audit.address} score ${audit.score} (pool ${event.pairAddress})`);
      } catch (error) {
        console.error(`[listener] audit failed for ${event.tokenAddress}:`, error);
      }
    },
  });

  // EIP-7702 delegation watcher: flags type-4 authorizations, mass
  // delegations, batch phishing, mass authorizations, unguarded executors
  // and known-sweeper traps as they appear on chain. Read-only, same
  // client as the pool listener; alerts are saved via the JSON store.
  const delegationWatcher = createDelegationWatcher({
    client,
    onAlert: (alert) => {
      console.log(`[eip7702] [${alert.level}] ${alert.kind} eoa=${alert.eoa ?? '-'} delegate=${alert.delegate} ${alert.reason}`);
      broadcastAlert(alert);
      // One alert sends one notification, in both modes. The call is
      // fire-and-forget on purpose: a slow channel must never hold
      // up the watcher, and notifyAll never throws anyway.
      void notifyAll(notifiers, alertToNotifyEvent(alert), notifyOptions);
      if (MODE === 'agents') {
        routerOnAlert(alert)
          .then((decisions) => {
            // One decision sends one notification.
            for (const decision of decisions) {
              void notifyAll(notifiers, decisionToNotifyEvent(decision), notifyOptions);
            }
          })
          .catch((error) => {
            console.error('[agents] router failed:', error);
          });
      }
    },
  });
  delegationWatcher.start();

  const shutdown = () => {
    console.log('Shutting down...');
    stop();
    delegationWatcher.stop();
    // server.close waits for established connections, and SSE
    // connections never end on their own: with a dashboard tab open
    // the process would hang here. Drop the live connections first,
    // and force the exit after a short grace period either way.
    server.closeAllConnections();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error('Fatal startup error:', error);
  process.exit(1);
});
