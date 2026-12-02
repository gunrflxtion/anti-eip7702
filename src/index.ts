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
import {
  parseWatchWallets,
  scanApprovalHistory,
  createWatchlistWatcher,
  findingToAlert,
  type WatchlistFinding,
} from './watchlist.js';
import { loadWatchlist, saveWatchlist } from './store.js';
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

  // Locked-wallet watchlist (the product's core): the user locks their
  // own wallet addresses in WATCH_WALLETS. At startup, scan each
  // wallet's approval history over APPROVAL_HISTORY_BLOCKS and keep
  // only approvals that are still live on chain. Then watch new blocks
  // for fresh approvals and for tokens leaving to a known drainer.
  // Read-only throughout: no signing, no transactions.
  const watchWallets = parseWatchWallets(process.env.WATCH_WALLETS);
  const historyBlocksRaw = Number(process.env.APPROVAL_HISTORY_BLOCKS ?? 20000);
  const historyBlocks =
    Number.isFinite(historyBlocksRaw) && historyBlocksRaw > 0 ? Math.floor(historyBlocksRaw) : 20000;
  // Log queries go through the FALLBACK rpc only. The primary public
  // node rejects address-less eth_getLogs outright, and the fallback
  // transport would waste one failed round trip per chunk before
  // reaching the RPC that actually answers (drpc, 100-block ranges).
  const logsClient = createPublicClient({
    chain: mainnet,
    transport: http(RPC_URL_FALLBACK),
  });
  let watchlistWatcher: { start(): void; stop(): void } | null = null;
  if (watchWallets.length > 0) {
    console.log(`[watchlist] locked wallets: ${watchWallets.join(', ')} (history ${historyBlocks} blocks)`);
    void (async () => {
      try {
        const head = await logsClient.getBlockNumber();
        const fromBlock = head > BigInt(historyBlocks) ? head - BigInt(historyBlocks) : 0n;
        const allFindings: WatchlistFinding[] = [];
        let failedChunks = 0;
        for (const wallet of watchWallets) {
          const { findings, failedChunks: failed } = await scanApprovalHistory(logsClient, wallet, fromBlock, head);
          failedChunks += failed;
          for (const finding of findings) {
            allFindings.push(finding);
            const alert = findingToAlert(finding);
            console.log(`[watchlist] [${finding.level}] risky approval wallet=${finding.wallet} token=${finding.token} spender=${finding.spender}`);
            broadcastAlert(alert);
            void notifyAll(notifiers, alertToNotifyEvent(alert), notifyOptions);
          }
        }
        const previous = await loadWatchlist();
        const merged = new Map<string, WatchlistFinding>();
        for (const f of previous.findings) merged.set(f.id, f);
        for (const f of allFindings) merged.set(f.id, f);
        await saveWatchlist({
          wallets: watchWallets,
          findings: [...merged.values()],
          updatedAt: new Date().toISOString(),
        });
        console.log(
          `[watchlist] history scan done: ${allFindings.length} live risky approval(s)` +
            (failedChunks > 0 ? `, ${failedChunks} chunk(s) failed - history is incomplete, re-scan on next restart` : ', full window scanned'),
        );
      } catch (error) {
        console.error('[watchlist] history scan failed:', error);
      }
    })();
    watchlistWatcher = createWatchlistWatcher({
      client: logsClient,
      wallets: watchWallets,
      onFinding: (finding) => {
        void (async () => {
          try {
            const state = await loadWatchlist();
            const merged = new Map<string, WatchlistFinding>();
            for (const f of state.findings) merged.set(f.id, f);
            merged.set(finding.id, finding);
            await saveWatchlist({
              wallets: watchWallets,
              findings: [...merged.values()],
              updatedAt: new Date().toISOString(),
            });
          } catch (error) {
            console.error('[watchlist] failed to save finding:', error);
          }
        })();
      },
      onAlert: (alert) => {
        console.log(`[watchlist] [${alert.level}] ${alert.kind} eoa=${alert.eoa ?? '-'} delegate=${alert.delegate} ${alert.reason.slice(0, 120)}`);
        broadcastAlert(alert);
        void notifyAll(notifiers, alertToNotifyEvent(alert), notifyOptions);
      },
    });
    watchlistWatcher.start();
  } else {
    console.log('[watchlist] no WATCH_WALLETS set: locked-wallet monitoring is off (set WATCH_WALLETS in .env to turn it on)');
  }

  const shutdown = () => {
    console.log('Shutting down...');
    stop();
    delegationWatcher.stop();
    watchlistWatcher?.stop();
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
