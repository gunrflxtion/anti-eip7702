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
import { loadWatchlist, saveWatchlist, saveEip7702Alert, loadEip7702Alerts } from './store.js';
import { parseWatchEntries, type WatchEntry } from './watchEntries.js';
import { routeNotifyEvent } from './notifyRouter.js';
import {
  enrichSwap,
  createEnrichQueue,
  createTokenMetaCache,
  formatTokenAmount,
  routeLabel,
} from './enrich.js';
import {
  CHAINS,
  parseChainSelection,
  applyRpcOverride,
  type ChainConfig,
} from './chains.js';
import type { PublicClient } from 'viem';
import type { InferredSwap } from './swapInfer.js';
import type { Eip7702Alert } from './types.js';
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
// Random pool scanner: OFF by default. The product watches the user's
// own locked wallets, not random new pools. Set ENABLE_POOL_SCANNER=true
// only for a demo of the old chain-wide audit feed.
const ENABLE_POOL_SCANNER = process.env.ENABLE_POOL_SCANNER === 'true';
// Chain-wide delegation watcher: OFF by default. The product watches
// the user's own locked wallets, not everyone's delegations. Each
// chain's watchlist watcher auto-detects delegation for the locked
// wallets themselves; set ENABLE_DELEGATION_WATCHER=true only to turn
// the public mass-delegation / batch-phishing scan back on.
const ENABLE_DELEGATION_WATCHER = process.env.ENABLE_DELEGATION_WATCHER === 'true';
// Tx + NFT movement alerts: on by default, TX_ALERTS=false turns the
// movement stream off (risky approvals and risky transfers still fire).
const TX_ALERTS = process.env.TX_ALERTS !== 'false';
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

  // Locked-wallet entries (addr:owner:chatId) for per-owner routing.
  // The global TELEGRAM_CHAT_ID stays the fallback for alerts with no
  // owner chat id and for chain-wide alerts (eoa null).
  const watchEntries: WatchEntry[] = parseWatchEntries(process.env.WATCH_WALLETS);
  const fallbackChatId = process.env.TELEGRAM_CHAT_ID || undefined;
  // Telegram per-owner routing needs somewhere to send: when the
  // bot token is set but there is no global chat id, every watch
  // entry must carry its own chatId. Fail fast with a clear message
  // instead of silently dropping every alert. (When no bot token is
  // set at all, Telegram is simply off and dashboard + console
  // still work, so nothing to validate.)
  if (process.env.TELEGRAM_BOT_TOKEN && !fallbackChatId) {
    const missing = watchEntries.filter((e) => !e.chatId);
    if (missing.length > 0) {
      console.error(
        `[config] TELEGRAM_BOT_TOKEN is set but TELEGRAM_CHAT_ID is empty, and ${missing.length} watch ${missing.length === 1 ? 'entry has' : 'entries have'} no chatId (${missing.map((e) => e.address).join(', ')}). Add addr:owner:chatId for each wallet, or set TELEGRAM_CHAT_ID as the fallback. Refusing to start.`,
      );
      process.exit(1);
    }
  }
  async function notifyRouted(alert: Eip7702Alert): Promise<void> {
    const event = routeNotifyEvent(
      alertToNotifyEvent(alert),
      watchEntries,
      alert,
      fallbackChatId,
    );
    await notifyAll(notifiers, event, notifyOptions);
  }

  // Agents mode: fan one alert out to the registered wallet agents.
  // The router evaluates every agent and returns decisions; each
  // decision sends one notification. Engine mode never calls this.
  // Every alert source funnels through here (chain-wide delegation
  // watcher, locked-wallet watchlist, swap enrichment) so agents
  // mode actually sees the product's alerts instead of none.
  function fanOutToAgents(alert: Eip7702Alert): void {
    if (MODE !== 'agents') return;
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

  // Random pool scanner: only when ENABLE_POOL_SCANNER=true. The
  // product watches the user's own locked wallets, not random pools.
  let stopListener: () => void = () => {};
  if (ENABLE_POOL_SCANNER) {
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
    stopListener = stop;
  } else {
    console.log('[scanner] pool scanner off (ENABLE_POOL_SCANNER=false): watching locked wallets only');
  }

  // EIP-7702 delegation watcher (PUBLIC chain-wide scan): flags
  // type-4 authorizations, mass delegations, batch phishing, mass
  // authorizations, unguarded executors and known-sweeper traps as
  // they appear on chain. OFF by default: the product auto-detects
  // delegation for the user's own locked wallets instead (each
  // chain's watchlist watcher), which is quieter and exactly what
  // the user asked for. The on-demand /api/check-delegation endpoint
  // still works when this is off.
  const delegationWatcher = createDelegationWatcher({
    client,
    onAlert: (alert) => {
      console.log(`[eip7702] [${alert.level}] ${alert.kind} eoa=${alert.eoa ?? '-'} delegate=${alert.delegate} ${alert.reason}`);
      broadcastAlert(alert);
      // One alert sends one notification, in both modes. The call is
      // fire-and-forget on purpose: a slow channel must never hold
      // up the watcher, and notifyRouted never throws anyway.
      // Routed: the wallet owner's chat id when the alert is about
      // one locked wallet, else the global chat id.
      void notifyRouted(alert);
      fanOutToAgents(alert);
    },
  });
  if (ENABLE_DELEGATION_WATCHER) {
    delegationWatcher.start();
  } else {
    console.log('[eip7702] chain-wide delegation watcher off (locked wallets only): set ENABLE_DELEGATION_WATCHER=true to turn the public scan back on');
  }

  // Locked-wallet watchlist (the product's core), on EVERY Uniswap
  // chain: the user locks their own wallet addresses in
  // WATCH_WALLETS, and each chain gets its own client, history scan,
  // and live watcher. Alerts are chain-tagged (ids include the chain
  // slug). Read-only throughout: no signing, no transactions.
  // CHAINS env picks a subset (slugs or ids, comma-separated);
  // unset means all 22 Uniswap EVM chains. RPC_<SLUG> overrides a
  // chain's RPC. The history scans run 4 chains at a time so the
  // free RPCs are not hammered at startup; their findings merge and
  // save once, so concurrent scans cannot clobber each other's file.
  const watchWallets = parseWatchWallets(process.env.WATCH_WALLETS);
  const historyBlocksRaw = Number(process.env.APPROVAL_HISTORY_BLOCKS ?? 20000);
  const historyBlocks =
    Number.isFinite(historyBlocksRaw) && historyBlocksRaw > 0 ? Math.floor(historyBlocksRaw) : 20000;
  const chains = parseChainSelection(process.env.CHAINS).map(applyRpcOverride);
  const watchlistWatchers: { start(): void; stop(): void }[] = [];

  // One chain's watcher + enrich worker + history scan. The watcher
  // starts at once (it reads from the current head); the scan runs
  // in the background and returns its findings for a single merge.
  function setupChainWatchlist(
    chainCfg: ChainConfig,
    chainClient: PublicClient,
    chainLogsClient: PublicClient,
  ): {
    watcher: { start(): void; stop(): void };
    scan: () => Promise<{ findings: WatchlistFinding[]; failedChunks: number }>;
  } {
    const scan = async (): Promise<{ findings: WatchlistFinding[]; failedChunks: number }> => {
      const allFindings: WatchlistFinding[] = [];
      let failedChunks = 0;
      try {
        const head = await chainLogsClient.getBlockNumber();
        const fromBlock = head > BigInt(historyBlocks) ? head - BigInt(historyBlocks) : 0n;
        for (const wallet of watchWallets) {
          const { findings, failedChunks: failed } = await scanApprovalHistory(
            chainLogsClient,
            chainCfg,
            wallet,
            fromBlock,
            head,
          );
          failedChunks += failed;
          // Ids already notified on a previous run: a restart
          // re-scans the same window, so without this every live
          // approval is re-notified to every owner on every restart.
          // The alert is still saved (dedupe by id) and broadcast;
          // only the notify is skipped for ids already sent. A new
          // approval for the same pair gets a new tx hash in its id,
          // so it still notifies.
          const alreadySent = new Set((await loadEip7702Alerts()).map((a) => a.id));
          for (const finding of findings) {
            allFindings.push(finding);
            const alert = findingToAlert(finding);
            // History finding: the notify title says so.
            alert.detail = 'live approval from history';
            console.log(`[watchlist] [${chainCfg.slug}] [${finding.level}] risky approval wallet=${finding.wallet} token=${finding.token} spender=${finding.spender}`);
            await saveEip7702Alert(alert);
            broadcastAlert(alert);
            if (!alreadySent.has(alert.id)) {
              void notifyRouted(alert);
              alreadySent.add(alert.id);
            }
          }
        }
        console.log(
          `[watchlist] [${chainCfg.slug}] history scan done: ${allFindings.length} live risky approval(s)` +
            (failedChunks > 0 ? `, ${failedChunks} chunk(s) failed - history is incomplete, re-scan on next restart` : ', full window scanned'),
        );
      } catch (error) {
        console.error(`[watchlist] [${chainCfg.slug}] history scan failed:`, error);
      }
      return { findings: allFindings, failedChunks };
    };
    // Async enrichment worker (off the 12s poll hot path): swap
    // candidates get their pool/dex AND their router attached here
    // (Uniswap, 1inch, ParaSwap, OKX DEX, Bitget Swap, or any other
    // router contract the wallet called), then one swap alert is
    // saved + notified. A swap notifies once, after enrichment.
    const metaCache = createTokenMetaCache(chainClient);
    const enrichQueue = createEnrichQueue<InferredSwap>(async (swap) => {
      const enriched = await enrichSwap(chainClient, swap);
      const metaIn = await metaCache.getMeta(swap.tokenIn);
      const metaOut = await metaCache.getMeta(swap.tokenOut);
      const amountIn = formatTokenAmount(swap.amountIn, metaIn, swap.tokenIn);
      const amountOut = formatTokenAmount(swap.amountOut, metaOut, swap.tokenOut);
      const flagged =
        enriched.tokenInRisk === 'flagged' || enriched.tokenOutRisk === 'flagged';
      const route = enriched.route ? routeLabel(enriched.route) : null;
      const detail =
        `swap · ${amountOut} -> ${amountIn}` +
        (route ? ` via ${route}` : ' (inferred, no route found)');
      const alert: Eip7702Alert = {
        id: `swap:${chainCfg.slug}:${swap.txHash}:${swap.wallet.toLowerCase()}`,
        chain: chainCfg.slug,
        chainId: chainCfg.chainId,
        level: flagged ? 'critical' : 'high',
        kind: 'swap',
        eoa: swap.wallet,
        delegate: enriched.route?.pool ?? swap.tokenIn,
        reason:
          `Swap inferred for your locked wallet ${swap.wallet} on ${chainCfg.name}: ` +
          `${amountOut} -> ${amountIn} in tx ${swap.txHash}.` +
          (enriched.route
            ? enriched.route.dex !== 'unknown'
              ? ` Pool ${enriched.route.pool} (${enriched.route.dex}).`
              : ` Router ${route ?? enriched.route.pool}.`
            : ' No pool Swap log found in the receipt, so this is an inference from the wallet transfers, not a confirmed pool swap.') +
          (flagged ? ' One of the tokens is flagged.' : ''),
        txHash: swap.txHash,
        blockNumber: swap.blockNumber,
        createdAt: new Date().toISOString(),
        detail,
      };
      await saveEip7702Alert(alert);
      broadcastAlert(alert);
      await notifyRouted(alert);
      fanOutToAgents(alert);
    });
    const watcher = createWatchlistWatcher({
      client: chainLogsClient,
      chain: chainCfg,
      wallets: watchWallets,
      txAlerts: TX_ALERTS,
      onSwapCandidate: (swap) => enrichQueue.enqueue(swap),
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
        console.log(`[watchlist] [${chainCfg.slug}] [${alert.level}] ${alert.kind} eoa=${alert.eoa ?? '-'} delegate=${alert.delegate} ${alert.reason.slice(0, 120)}`);
        // Persist: the dashboard feed reads /api/alerts (the store),
        // so without this the alert is only a console line and a
        // transient SSE push. Dedupe by id keeps re-fires (e.g. a
        // delegation that is still there after a restart) from
        // duplicating; the store caps at 200.
        void saveEip7702Alert(alert);
        broadcastAlert(alert);
        void notifyRouted(alert);
        fanOutToAgents(alert);
      },
    });
    return { watcher, scan };
  }

  if (watchWallets.length > 0) {
    console.log(`[watchlist] locked wallets: ${watchWallets.join(', ')} (history ${historyBlocks} blocks, chains: ${chains.map((c) => c.slug).join(', ')})`);
    const scanJobs: (() => Promise<{ findings: WatchlistFinding[]; failedChunks: number }>)[] = [];
    for (const chainCfg of chains) {
      const chainClient = createPublicClient({
        chain: chainCfg.chain,
        transport: http(chainCfg.rpc),
      });
      // Log queries go through the chain's drpc RPC. The primary
      // public node rejects address-less eth_getLogs outright, and
      // the transfer-in query has no address field.
      const chainLogsClient = createPublicClient({
        chain: chainCfg.chain,
        // 30s timeout: the default 10s is too short when 4 history
        // scans share the free RPCs at startup, and a timed-out poll
        // tick skips a whole 12s round.
        transport: http(chainCfg.logsRpc, { timeout: 30_000 }),
      });
      const { watcher, scan } = setupChainWatchlist(chainCfg, chainClient, chainLogsClient);
      watcher.start();
      watchlistWatchers.push(watcher);
      scanJobs.push(scan);
    }
    // History scans run 4 chains at a time; findings merge and save
    // once, so no scan clobbers another's file.
    void (async () => {
      const all: WatchlistFinding[] = [];
      let failedTotal = 0;
      for (let i = 0; i < scanJobs.length; i += 4) {
        const batch = scanJobs.slice(i, i + 4);
        const results = await Promise.all(batch.map((job) => job()));
        for (const result of results) {
          all.push(...result.findings);
          failedTotal += result.failedChunks;
        }
      }
      const previous = await loadWatchlist();
      const merged = new Map<string, WatchlistFinding>();
      for (const f of previous.findings) merged.set(f.id, f);
      for (const f of all) merged.set(f.id, f);
      await saveWatchlist({
        wallets: watchWallets,
        findings: [...merged.values()],
        updatedAt: new Date().toISOString(),
      });
      console.log(
        `[watchlist] history scans done: ${all.length} live risky approval(s) across ${chains.length} chain(s)` +
          (failedTotal > 0 ? `, ${failedTotal} chunk(s) failed - history is incomplete, re-scan on next restart` : ''),
      );
    })();
  } else {
    console.log('[watchlist] no WATCH_WALLETS set: locked-wallet monitoring is off (set WATCH_WALLETS in .env to turn it on)');
  }

  const shutdown = () => {
    console.log('Shutting down...');
    stopListener();
    delegationWatcher.stop();
    for (const w of watchlistWatchers) w.stop();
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
