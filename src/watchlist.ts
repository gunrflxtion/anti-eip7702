// Locked-wallet watchlist: the product's core is NOT scanning the whole
// chain at random. The user locks their own wallet addresses in
// WATCH_WALLETS, and this module watches exactly those wallets:
//  - approval history: past ERC-20 Approval / ERC-721 ApprovalForAll
//    events, checked against their CURRENT on-chain state (a revoked
//    approval is not a finding);
//  - live approvals: new Approval events from a locked wallet;
//  - live transfers out to a known drainer/sweeper.
// Every finding carries a revoke instruction: the user revokes as soon
// as possible, it never waits for a dashboard visit. Read-only throughout:
// no signing, no transactions, no private key anywhere.
import { getAddress, type PublicClient } from 'viem';
import {
  isKnownGoodDelegate,
  isKnownSweeper,
  isDenylistedCaller,
  isKnownExecutor,
  checkDelegation,
  decideCheckDelegationLevel,
} from './eip7702Alert.js';
import type { AlertLevel, Eip7702Alert } from './types.js';
import {
  parseNftTransferLog,
  nftTransferToAlert,
  TRANSFER_SINGLE_TOPIC,
  TRANSFER_BATCH_TOPIC,
} from './nftAlert.js';
import { inferSwapFromTransfers, type TransferLeg } from './swapInfer.js';
import { createTokenMetaCache, formatTokenAmount } from './enrich.js';
import type { ChainConfig } from './chains.js';

export const APPROVAL_TOPIC =
  '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925';
export const APPROVAL_FOR_ALL_TOPIC =
  '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31';
export const TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const ALLOWANCE_ABI = [
  {
    name: 'allowance',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

const IS_APPROVED_FOR_ALL_ABI = [
  {
    name: 'isApprovedForAll',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'operator', type: 'address' },
    ],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

export type ApprovalKind = 'erc20' | 'erc721-all';

export interface WatchlistFinding {
  id: string;
  /** Chain slug, for example "base". Part of the id: the same
   *  approval can exist on two chains. */
  chain: string;
  chainId: number;
  wallet: string;
  token: string;
  spender: string;
  kind: ApprovalKind;
  level: AlertLevel;
  reason: string;
  blockNumber: number | null;
  txHash: string | null;
  /** True when the current on-chain allowance was read and is still live
   *  (allowance > 0 / approved true). False when the check could not be
   *  read (for example a non-ERC-20 token): the finding is kept, and the
   *  reason says so. */
  verifiedLive: boolean;
  createdAt: string;
}

// Parse WATCH_WALLETS: comma-separated entries, each either a plain
// address or addr:owner:chatId (see watchEntries.ts). Only the address
// part is kept here; the owner/chatId routing lives in notifyRouter.
// Invalid entries are skipped (never fatal: one typo must not kill
// the whole watchlist). Duplicates collapse case-insensitively,
// checksummed form is kept.
export function parseWatchWallets(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    // addr:owner:chatId entries: the address is the first colon part.
    const addr = trimmed.split(':')[0].trim();
    try {
      const checksummed = getAddress(addr);
      const key = checksummed.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(checksummed);
      }
    } catch {
      console.warn(`[watchlist] ignoring invalid WATCH_WALLETS entry: ${trimmed}`);
    }
  }
  return out;
}

export function revokeLinks(wallet: string): { revokeCash: string; etherscan: string } {
  return {
    revokeCash: `https://revoke.cash/address/${wallet}`,
    etherscan: `https://etherscan.io/tokenapprovalchecker?a=${wallet}`,
  };
}

// The revoke instruction every approval finding carries. Plain words,
// exact links, no em-dash.
export function revokeInstruction(wallet: string, token: string, spender: string): string {
  const links = revokeLinks(wallet);
  return (
    `Revoke as soon as possible: open ${links.revokeCash}, find token ${token} approved to ${spender}, and revoke it. ` +
    `Etherscan Token Approval Checker works too: ${links.etherscan}. ` +
    `Until you revoke, that spender can move the approved tokens.`
  );
}

export function assessApproval(args: {
  spender: string;
  kind: ApprovalKind;
}): { level: AlertLevel; reason: string } {
  if (isKnownSweeper(args.spender)) {
    return {
      level: 'critical',
      reason:
        'spender is a known sweeper contract (Binance Oct 2026 sweeper). Any approved token can be taken the moment it lands. Revoke immediately.',
    };
  }
  if (isDenylistedCaller(args.spender)) {
    return {
      level: 'critical',
      reason:
        'spender is a known drainer (denylist, 30 Nov 2026 case). Revoke immediately.',
    };
  }
  if (isKnownGoodDelegate(args.spender)) {
    return {
      level: 'low',
      reason: 'spender is a known good smart-account delegate (allowlisted). Normal wallet setup, no action needed.',
    };
  }
  if (isKnownExecutor(args.spender)) {
    return {
      level: 'low',
      reason: 'spender is a known Uniswap router. Approvals to it are normal for swaps, no action needed.',
    };
  }
  return {
    level: 'high',
    reason:
      'spender is an unverified contract. This approval lets it move your tokens. If you do not recognize it, revoke it.',
  };
}

function paddedTopic(address: string): `0x${string}` {
  return `0x${address.slice(2).padStart(64, '0')}` as `0x${string}`;
}

// Raw eth_getLogs via client.request. viem 2.58's getLogs action has NO
// `topics` parameter: it builds topics from an ABI `event`/`events`
// argument, and a raw `topics` array passed to it is silently dropped,
// so the RPC gets an unfiltered query (drpc then fails with "query
// exceeds max results 20000"). The raw request preserves topics
// exactly, verified live against drpc 2 Dec 2026.
async function fetchLogs(
  client: PublicClient,
  args: { fromBlock: bigint; toBlock: bigint; topics: (string | string[] | null)[] },
): Promise<any[]> {
  const hex = (n: bigint): `0x${string}` => `0x${n.toString(16)}` as `0x${string}`;
  // Free RPCs fail intermittently under the server's concurrent load
  // (live run 2 Dec 2026: 70 of 200 scan chunks failed with plain
  // "RPC Request failed" while the same calls worked standalone).
  // Retry with backoff instead of dropping the chunk on first failure.
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return (await (client as any).request({
        method: 'eth_getLogs',
        params: [{ fromBlock: hex(args.fromBlock), toBlock: hex(args.toBlock), topics: args.topics }],
      })) as any[];
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
      }
    }
  }
  throw lastError;
}

function topicToAddress(topic: string | undefined): string | null {
  if (!topic || topic.length < 42) return null;
  try {
    return getAddress(`0x${topic.slice(-40)}`);
  } catch {
    return null;
  }
}

function readLogAmount(log: any): bigint {
  try {
    if (log.data && log.data !== '0x') return BigInt(log.data);
  } catch {
    // Unparsable data: treat as zero below.
  }
  return 0n;
}

function shortAddress(address: string): string {
  return address.length > 13
    ? `${address.slice(0, 6)}...${address.slice(-4)}`
    : address;
}

export function findingToAlert(finding: WatchlistFinding): Eip7702Alert {
  return {
    id: `approval:${finding.chain}:${finding.txHash ?? 'history'}:${finding.wallet.toLowerCase()}:${finding.token.toLowerCase()}:${finding.spender.toLowerCase()}`,
    chain: finding.chain,
    chainId: finding.chainId,
    level: finding.level,
    kind: 'risky-approval',
    eoa: finding.wallet,
    delegate: finding.spender,
    reason: finding.reason,
    txHash: finding.txHash,
    blockNumber: finding.blockNumber,
    createdAt: finding.createdAt,
    // Notify title detail: "approval · spender 0x...". The history
    // scan overrides this with "live approval from history".
    detail: `approval · spender ${shortAddress(finding.spender)}`,
  };
}

/** One tx alert for a token transfer in/out of a locked wallet.
 *  Movements alert at level high with the ALERT label; the formatted
 *  amount ("120 USDC") comes from the token-meta cache when it
 *  resolves, else the raw amount. */
export async function txTransferToAlert(args: {
  chain: ChainConfig;
  wallet: string;
  token: string;
  from: string;
  to: string;
  amount: bigint;
  txHash: string | null;
  blockNumber: number;
  getMeta: (token: string) => Promise<{ decimals: number | null; symbol: string | null; name: string | null } | null>;
}): Promise<Eip7702Alert> {
  const direction = args.to.toLowerCase() === args.wallet.toLowerCase() ? 'in' : 'out';
  const counterparty = direction === 'in' ? args.from : args.to;
  const meta = await args.getMeta(args.token);
  const formatted = formatTokenAmount(args.amount, meta, args.token);
  const detail = `transfer ${direction} · ${formatted}`;
  return {
    // The chain and the token are part of the id: one tx can move
    // two different tokens in the same direction, the same tx hash
    // can exist on two chains, and the store dedupes by id.
    id: `tx-alert:${args.chain.slug}:${args.txHash ?? 'live'}:${args.wallet.toLowerCase()}:${direction}:${args.token.toLowerCase()}`,
    chain: args.chain.slug,
    chainId: args.chain.chainId,
    level: 'high',
    kind: 'tx-alert',
    eoa: args.wallet,
    delegate: counterparty,
    reason:
      `Token transfer ${direction} for your locked wallet ${args.wallet}: ` +
      `${formatted} of token ${args.token} ` +
      `${direction === 'in' ? 'from' : 'to'} ${counterparty}. ` +
      `Tx ${args.txHash ?? 'unknown'}.`,
    txHash: args.txHash,
    blockNumber: args.blockNumber,
    createdAt: new Date().toISOString(),
    detail,
  };
}

// Scan past approvals for one wallet, then keep only the ones that are
// still live on chain right now. A historical approval that was later
// revoked (allowance 0 / approved false) is not a finding. Verification
// failures are kept and marked unverified instead of silently dropped.
export async function scanApprovalHistory(
  client: PublicClient,
  chain: ChainConfig,
  wallet: string,
  fromBlock: bigint,
  toBlock: bigint,
  // Free RPC tiers cap eth_getLogs ranges: drpc allows 100 blocks,
  // publicnode rejects address-less log queries outright. Keep chunks
  // at 100 so the scan works on the free fallback RPC. Deeper history
  // needs a dedicated node or an Etherscan key, not bigger chunks.
  chunkBlocks = 100,
): Promise<{ findings: WatchlistFinding[]; failedChunks: number }> {
  const paddedWallet = paddedTopic(wallet);
  let failedChunks = 0;
  // Latest log per (token, spender, kind): an approval supersedes an
  // earlier one for the same pair, and a revoke (value 0 / approved
  // false) supersedes a grant.
  const latest = new Map<
    string,
    { token: string; spender: string; kind: ApprovalKind; blockNumber: number; txHash: string | null; live: boolean }
  >();
  for (let start = fromBlock; start <= toBlock; start += BigInt(chunkBlocks)) {
    const end = start + BigInt(chunkBlocks) - 1n > toBlock ? toBlock : start + BigInt(chunkBlocks) - 1n;
    let logs: any[];
    try {
      logs = await fetchLogs(client, {
        fromBlock: start,
        toBlock: end,
        topics: [[APPROVAL_TOPIC, APPROVAL_FOR_ALL_TOPIC], [paddedWallet]],
      });
    } catch (error) {
      // Log one line, not the whole RPC error object: a failed chunk
      // used to dump ~50 KB of viem internals into the server log.
      // The count is returned so the caller can say plainly when the
      // scan is incomplete instead of reporting a clean zero.
      failedChunks++;
      const short = (error as any)?.shortMessage ?? (error as any)?.message ?? String(error);
      console.warn(`[watchlist] getLogs failed for blocks ${start}-${end}, skipping chunk: ${short}`);
      continue;
    }
    // Small pause between chunks: a burst of back-to-back log queries
    // is what the free RPC chokes on under the server's concurrent load.
    await new Promise((r) => setTimeout(r, 100));
    for (const log of logs) {
      const topic0 = (log.topics?.[0] ?? '').toLowerCase();
      const token = log.address;
      const spender = topicToAddress(log.topics?.[2]);
      if (!token || !spender) continue;
      if (topic0 === APPROVAL_TOPIC) {
        // ERC-20 Approval (and single-token ERC-721 Approval, same
        // topic): value 0 means the approval was revoked.
        const value = readLogAmount(log);
        const key = `${token.toLowerCase()}:${spender.toLowerCase()}:erc20`;
        latest.set(key, {
          token,
          spender,
          kind: 'erc20',
          blockNumber: Number(log.blockNumber ?? 0),
          txHash: log.transactionHash ?? null,
          live: value > 0n,
        });
      } else if (topic0 === APPROVAL_FOR_ALL_TOPIC) {
        // ERC-721 ApprovalForAll: data is a bool, false means revoked.
        const approved = readLogAmount(log) !== 0n;
        const key = `${token.toLowerCase()}:${spender.toLowerCase()}:erc721-all`;
        latest.set(key, {
          token,
          spender,
          kind: 'erc721-all',
          blockNumber: Number(log.blockNumber ?? 0),
          txHash: log.transactionHash ?? null,
          live: approved,
        });
      }
    }
  }

  const findings: WatchlistFinding[] = [];
  for (const entry of latest.values()) {
    if (!entry.live) continue; // revoked in history: not a finding
    const assessment = assessApproval({ spender: entry.spender, kind: entry.kind });
    if (assessment.level === 'low') continue; // allowlisted / router: recorded nowhere, no noise
    // Verify the approval is still live on chain right now.
    let verifiedLive = false;
    let verifiable = true;
    try {
      if (entry.kind === 'erc20') {
        const allowance = (await (client as any).readContract({
          address: entry.token as `0x${string}`,
          abi: ALLOWANCE_ABI,
          functionName: 'allowance',
          args: [wallet as `0x${string}`, entry.spender as `0x${string}`],
        })) as bigint;
        verifiedLive = allowance > 0n;
      } else {
        const approved = (await (client as any).readContract({
          address: entry.token as `0x${string}`,
          abi: IS_APPROVED_FOR_ALL_ABI,
          functionName: 'isApprovedForAll',
          args: [wallet as `0x${string}`, entry.spender as `0x${string}`],
        })) as boolean;
        verifiedLive = approved === true;
      }
    } catch {
      // Not a standard ERC-20/721 (or the call failed): keep the
      // finding, mark it unverified, say so in the reason.
      verifiable = false;
    }
    if (verifiable && !verifiedLive) continue; // revoked after the scanned window
    let reason = assessment.reason;
    if (!verifiable) {
      reason += ' Current allowance could not be verified on chain (non-standard token or RPC error). Check revoke.cash to confirm.';
    }
    reason += ` ${revokeInstruction(wallet, entry.token, entry.spender)}`;
    findings.push({
      id: `approval:${chain.slug}:history:${wallet.toLowerCase()}:${entry.token.toLowerCase()}:${entry.spender.toLowerCase()}:${entry.kind}`,
      chain: chain.slug,
      chainId: chain.chainId,
      wallet,
      token: getAddress(entry.token),
      spender: getAddress(entry.spender),
      kind: entry.kind,
      level: assessment.level,
      reason,
      blockNumber: entry.blockNumber,
      txHash: entry.txHash,
      verifiedLive,
      createdAt: new Date().toISOString(),
    });
  }
  return { findings, failedChunks };
}

// Live watcher for locked wallets. Polls new blocks for Approval and
// Transfer logs where the locked wallet is the owner/sender. A fresh
// risky approval fires immediately with its revoke instruction; a token
// transfer out to a known drainer or sweeper fires as CRITICAL. Every
// other token transfer in/out fires a tx alert (level high, ALERT
// label), every NFT transfer in/out fires an nft-transfer alert, and
// a same-tx out+in pair is handed to onSwapCandidate for async
// enrichment (the watcher never blocks on enrichment).
export function createWatchlistWatcher(options: {
  client: PublicClient;
  /** Chain this watcher reads. Alert ids are chain-scoped. */
  chain: ChainConfig;
  wallets: string[];
  onAlert?: (a: Eip7702Alert) => void;
  onFinding?: (f: WatchlistFinding) => void;
  onSwapCandidate?: (swap: import('./swapInfer.js').InferredSwap) => void;
  pollIntervalMs?: number;
  /** Tx + NFT movement alerts. Default true; TX_ALERTS=false turns
   *  the movement stream off (risky approvals and risky transfers
   *  still fire). */
  txAlerts?: boolean;
  /** Locked-wallet delegation auto-detect: on each check, read the
   *  locked wallet's code and alert when it is delegated to a
   *  non-allowlisted contract. Default true. This is the ONLY
   *  delegation auto-detect: the public chain-wide delegation
   *  scanner is off by default (ENABLE_DELEGATION_WATCHER). */
  checkDelegation?: boolean;
  /** Token metadata source for amount formatting. Defaults to a
   *  cached readContract lookup on the same client. */
  metaCache?: { getMeta(token: string): Promise<import('./enrich.js').TokenMeta | null> };
}): { start(): void; stop(): void } {
  const {
    client,
    chain,
    wallets,
    onAlert,
    onFinding,
    onSwapCandidate,
    pollIntervalMs = 12_000,
    txAlerts = true,
  } = options;
  const metaCache = options.metaCache ?? createTokenMetaCache(client);
  const paddedWallets = wallets.map((w) => paddedTopic(w));
  const walletSet = new Set(wallets.map((w) => w.toLowerCase()));
  let lastProcessedBlock: bigint | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tickCount = 0;
  // Last known delegate per locked wallet (lowercase wallet ->
  // lowercase delegate). An alert fires only when the delegate
  // CHANGES, so a still-delegated wallet does not re-notify every
  // minute. Absent means not delegated (or never checked).
  const lastDelegateByWallet = new Map<string, string>();

  const MAX_CATCHUP_BLOCKS = 100;

  // Delegation auto-detect for the locked wallets ONLY. Reads each
  // wallet's code (0xef0100 prefix means EIP-7702 delegated) and
  // alerts when the delegate is not allowlisted. A read failure is
  // unknown, never "not delegated": the state is left untouched and
  // no alert fires. An allowlisted delegate (Coinbase, MetaMask,
  // Uniswap Calibur, Kernel) is recorded but never alerts.
  async function checkWalletDelegations(headBlock: bigint): Promise<void> {
    for (const wallet of wallets) {
      let result: Awaited<ReturnType<typeof checkDelegation>>;
      try {
        result = await checkDelegation(client, wallet as `0x${string}`);
      } catch {
        continue;
      }
      if (result.delegated === null) continue;
      const key = wallet.toLowerCase();
      if (result.delegated && result.delegate) {
        const delegate = result.delegate.toLowerCase();
        if (lastDelegateByWallet.get(key) === delegate) continue;
        lastDelegateByWallet.set(key, delegate);
        const { level, reason } = decideCheckDelegationLevel({
          delegate: result.delegate,
          hasMassDelegationAlert: false,
        });
        if (level === 'low') {
          console.log(`[watchlist] [${chain.slug}] wallet ${wallet} delegated to allowlisted ${result.delegate}, no alert`);
          continue;
        }
        const alert: Eip7702Alert = {
          id: `delegation:${chain.slug}:${key}:${delegate}`,
          chain: chain.slug,
          chainId: chain.chainId,
          level,
          kind: 'delegation',
          eoa: wallet,
          delegate: result.delegate,
          reason:
            `${reason} To remove this delegation, send a type-4 transaction from this wallet with an authorization for the zero address (0x0000000000000000000000000000000000000000).`,
          txHash: null,
          blockNumber: Number(headBlock),
          createdAt: new Date().toISOString(),
          detail: `delegation · delegate ${shortAddress(result.delegate)}`,
        };
        try {
          onAlert?.(alert);
        } catch (error) {
          console.error('[watchlist] onAlert failed:', error);
        }
      } else if (lastDelegateByWallet.has(key)) {
        console.log(`[watchlist] [${chain.slug}] wallet ${wallet} is no longer delegated (was ${lastDelegateByWallet.get(key)})`);
        lastDelegateByWallet.delete(key);
      }
    }
  }

  async function tick(): Promise<void> {
    try {
      const head = await client.getBlockNumber({ cacheTime: 0 });
      tickCount++;
      // First tick (startup, so an already-delegated wallet is
      // caught at once) and every 5th tick after that (60s). One
      // eth_getCode per locked wallet per check.
      if (options.checkDelegation !== false && (tickCount === 1 || tickCount % 5 === 0)) {
        await checkWalletDelegations(head);
      }
      if (lastProcessedBlock === null) {
        lastProcessedBlock = head;
        return;
      }
      if (head <= lastProcessedBlock) return;
      const startBlock = lastProcessedBlock + 1n;
      let processedUpTo = lastProcessedBlock;
      for (let bn = startBlock; bn <= head; bn++) {
        if (stopped) return;
        if (bn - startBlock >= BigInt(MAX_CATCHUP_BLOCKS)) break;
        // Transfer legs seen in this block, for same-tx swap inference.
        const blockLegs: TransferLeg[] = [];
        try {
          const logs = await fetchLogs(client, {
            fromBlock: bn,
            toBlock: bn,
            topics: [[APPROVAL_TOPIC, APPROVAL_FOR_ALL_TOPIC, TRANSFER_TOPIC], paddedWallets],
          });
          for (const log of logs) {
            const topic0 = (log.topics?.[0] ?? '').toLowerCase();
            const token = log.address;
            const owner = topicToAddress(log.topics?.[1]);
            if (!owner || !walletSet.has(owner.toLowerCase())) continue;
            if (topic0 === APPROVAL_TOPIC) {
              const spender = topicToAddress(log.topics?.[2]);
              if (!spender) continue;
              const value = readLogAmount(log);
              if (value === 0n) continue; // a revoke, not a grant
              const assessment = assessApproval({ spender, kind: 'erc20' });
              if (assessment.level === 'low') continue;
              const finding: WatchlistFinding = {
                id: `approval:${chain.slug}:${log.transactionHash ?? 'live'}:${owner.toLowerCase()}:${token.toLowerCase()}:${spender.toLowerCase()}:erc20`,
                chain: chain.slug,
                chainId: chain.chainId,
                wallet: owner,
                token: getAddress(token),
                spender: getAddress(spender),
                kind: 'erc20',
                level: assessment.level,
                reason: `${assessment.reason} ${revokeInstruction(owner, token, spender)}`,
                blockNumber: Number(log.blockNumber ?? bn),
                txHash: log.transactionHash ?? null,
                verifiedLive: true,
                createdAt: new Date().toISOString(),
              };
              try {
                onFinding?.(finding);
              } catch (error) {
                console.error('[watchlist] onFinding failed:', error);
              }
              try {
                onAlert?.(findingToAlert(finding));
              } catch (error) {
                console.error('[watchlist] onAlert failed:', error);
              }
            } else if (topic0 === APPROVAL_FOR_ALL_TOPIC) {
              const spender = topicToAddress(log.topics?.[2]);
              if (!spender) continue;
              if (readLogAmount(log) === 0n) continue; // revoked
              const assessment = assessApproval({ spender, kind: 'erc721-all' });
              if (assessment.level === 'low') continue;
              const finding: WatchlistFinding = {
                id: `approval:${chain.slug}:${log.transactionHash ?? 'live'}:${owner.toLowerCase()}:${token.toLowerCase()}:${spender.toLowerCase()}:erc721-all`,
                chain: chain.slug,
                chainId: chain.chainId,
                wallet: owner,
                token: getAddress(token),
                spender: getAddress(spender),
                kind: 'erc721-all',
                level: assessment.level,
                reason: `${assessment.reason} ${revokeInstruction(owner, token, spender)}`,
                blockNumber: Number(log.blockNumber ?? bn),
                txHash: log.transactionHash ?? null,
                verifiedLive: true,
                createdAt: new Date().toISOString(),
              };
              try {
                onFinding?.(finding);
              } catch (error) {
                console.error('[watchlist] onFinding failed:', error);
              }
              try {
                onAlert?.(findingToAlert(finding));
              } catch (error) {
                console.error('[watchlist] onAlert failed:', error);
              }
            } else if (topic0 === TRANSFER_TOPIC) {
              // Tokens leaving a locked wallet. An ERC-721 Transfer
              // carries the tokenId in topic[3]; it is an NFT move,
              // not a swap leg and not an ERC-20 transfer.
              const to = topicToAddress(log.topics?.[2]);
              if (!to) continue;
              if (log.topics?.[3]) {
                if (isKnownSweeper(to) || isDenylistedCaller(to)) {
                  const alert: Eip7702Alert = {
                    id: `risky-transfer:${chain.slug}:${log.transactionHash ?? 'live'}:${owner.toLowerCase()}`,
                    chain: chain.slug,
                    chainId: chain.chainId,
                    level: 'critical',
                    kind: 'risky-transfer',
                    eoa: owner,
                    delegate: to,
                    reason:
                      `Tokens left your locked wallet to a known drainer/sweeper (${to}). ` +
                      `If this was not you, check the transaction and revoke any approval to that address at once: ${revokeLinks(owner).revokeCash}.`,
                    txHash: log.transactionHash ?? null,
                    blockNumber: Number(log.blockNumber ?? bn),
                    createdAt: new Date().toISOString(),
                    detail: 'tokens to known drainer',
                  };
                  try {
                    onAlert?.(alert);
                  } catch (error) {
                    console.error('[watchlist] onAlert failed:', error);
                  }
                  continue;
                }
                if (!txAlerts) continue;
                const nft = parseNftTransferLog(log);
                if (nft) {
                  const meta = await metaCache.getMeta(nft.token);
                  const alert = nftTransferToAlert(
                    nft,
                    owner,
                    meta?.symbol ?? meta?.name ?? undefined,
                    chain,
                  );
                  try {
                    onAlert?.(alert);
                  } catch (error) {
                    console.error('[watchlist] onAlert failed:', error);
                  }
                }
                continue;
              }
              const amount = readLogAmount(log);
              blockLegs.push({
                token,
                from: owner,
                to,
                amount,
                txHash: log.transactionHash ?? '',
                blockNumber: Number(log.blockNumber ?? bn),
              });
              if (isKnownSweeper(to) || isDenylistedCaller(to)) {
                const alert: Eip7702Alert = {
                  id: `risky-transfer:${chain.slug}:${log.transactionHash ?? 'live'}:${owner.toLowerCase()}`,
                  chain: chain.slug,
                  chainId: chain.chainId,
                  level: 'critical',
                  kind: 'risky-transfer',
                  eoa: owner,
                  delegate: to,
                  reason:
                    `Tokens left your locked wallet to a known drainer/sweeper (${to}). ` +
                    `If this was not you, check the transaction and revoke any approval to that address at once: ${revokeLinks(owner).revokeCash}.`,
                  txHash: log.transactionHash ?? null,
                  blockNumber: Number(log.blockNumber ?? bn),
                  createdAt: new Date().toISOString(),
                  detail: 'tokens to known drainer',
                };
                try {
                  onAlert?.(alert);
                } catch (error) {
                  console.error('[watchlist] onAlert failed:', error);
                }
                continue;
              }
              if (!txAlerts) continue;
              const txAlert = await txTransferToAlert({
                chain,
                wallet: owner,
                token,
                from: owner,
                to,
                amount,
                txHash: log.transactionHash ?? null,
                blockNumber: Number(log.blockNumber ?? bn),
                getMeta: metaCache.getMeta,
              });
              try {
                onAlert?.(txAlert);
              } catch (error) {
                console.error('[watchlist] onAlert failed:', error);
              }
            }
          }
          // Transfers IN (query B): ERC-20/721 Transfer where the
          // locked wallet is the recipient (topic2). A self-transfer
          // (wallet -> wallet) is already covered by the out-query.
          if (txAlerts || onSwapCandidate) {
            try {
              const inLogs = await fetchLogs(client, {
                fromBlock: bn,
                toBlock: bn,
                topics: [[TRANSFER_TOPIC], null, paddedWallets],
              });
              for (const log of inLogs) {
                const topic0 = (log.topics?.[0] ?? '').toLowerCase();
                if (topic0 !== TRANSFER_TOPIC.toLowerCase()) continue;
                const token = log.address;
                const from = topicToAddress(log.topics?.[1]);
                const to = topicToAddress(log.topics?.[2]);
                if (!token || !from || !to) continue;
                if (!walletSet.has(to.toLowerCase())) continue;
                if (walletSet.has(from.toLowerCase())) continue;
                if (log.topics?.[3]) {
                  // ERC-721 Transfer: an NFT move, not a swap leg.
                  if (!txAlerts) continue;
                  const nft = parseNftTransferLog(log);
                  if (nft) {
                    const meta = await metaCache.getMeta(nft.token);
                    const alert = nftTransferToAlert(
                      nft,
                      to,
                      meta?.symbol ?? meta?.name ?? undefined,
                      chain,
                    );
                    try {
                      onAlert?.(alert);
                    } catch (error) {
                      console.error('[watchlist] onAlert failed:', error);
                    }
                  }
                  continue;
                }
                const amount = readLogAmount(log);
                blockLegs.push({
                  token,
                  from,
                  to,
                  amount,
                  txHash: log.transactionHash ?? '',
                  blockNumber: Number(log.blockNumber ?? bn),
                });
                if (!txAlerts) continue;
                const txAlert = await txTransferToAlert({
                  chain,
                  wallet: to,
                  token,
                  from,
                  to,
                  amount,
                  txHash: log.transactionHash ?? null,
                  blockNumber: Number(log.blockNumber ?? bn),
                  getMeta: metaCache.getMeta,
                });
                try {
                  onAlert?.(txAlert);
                } catch (error) {
                  console.error('[watchlist] onAlert failed:', error);
                }
              }
            } catch (error) {
              console.warn('[watchlist] Failed to fetch transfer-in logs for block', bn, error);
            }
          }
          // ERC-1155 transfers (queries C/D): TransferSingle/Batch
          // where the wallet is the sender (C) or recipient (D).
          if (txAlerts) {
            try {
              const out1155 = await fetchLogs(client, {
                fromBlock: bn,
                toBlock: bn,
                topics: [[TRANSFER_SINGLE_TOPIC, TRANSFER_BATCH_TOPIC], null, paddedWallets],
              });
              const in1155 = await fetchLogs(client, {
                fromBlock: bn,
                toBlock: bn,
                topics: [[TRANSFER_SINGLE_TOPIC, TRANSFER_BATCH_TOPIC], null, null, paddedWallets],
              });
              for (const log of [...out1155, ...in1155]) {
                const nft = parseNftTransferLog(log);
                if (!nft) continue;
                const me = walletSet.has(nft.from.toLowerCase())
                  ? nft.from
                  : walletSet.has(nft.to.toLowerCase())
                    ? nft.to
                    : null;
                if (!me) continue;
                const meta = await metaCache.getMeta(nft.token);
                const alert = nftTransferToAlert(
                  nft,
                  me,
                  meta?.symbol ?? meta?.name ?? undefined,
                  chain,
                );
                try {
                  onAlert?.(alert);
                } catch (error) {
                  console.error('[watchlist] onAlert failed:', error);
                }
              }
            } catch (error) {
              console.warn('[watchlist] Failed to fetch ERC-1155 logs for block', bn, error);
            }
          }
          // Swap inference for this block: one tx with a token out
          // and a different token in for the same wallet. The
          // candidate goes to the async enricher; the watcher never
          // blocks on enrichment.
          if (onSwapCandidate) {
            for (const wallet of wallets) {
              const swap = inferSwapFromTransfers(wallet, blockLegs, chain);
              if (swap) {
                try {
                  onSwapCandidate(swap);
                } catch (error) {
                  console.error('[watchlist] onSwapCandidate failed:', error);
                }
              }
            }
          }
        } catch (error) {
          const short = (error as any)?.shortMessage ?? (error as any)?.message ?? String(error);
          console.warn(`[watchlist] [${chain.slug}] Failed to fetch logs for block ${bn}: ${short}. Block will be retried on the next tick, not skipped.`);
          // Do NOT advance past a failed block: its approvals,
          // transfers and swap legs would be lost forever with no
          // trace on the dashboard. Break out and let the next tick
          // retry the same block (fetchLogs already retried 4x
          // inside). A block that fails forever stalls this chain's
          // watcher visibly in the log instead of silently dropping
          // events, which is the worse failure for a security
          // product.
          break;
        }
        processedUpTo = bn;
      }
      lastProcessedBlock = processedUpTo;
    } catch (error) {
      // One line, not the whole RPC error object: a rate-limited
      // chain polls every 12s and would flood the log otherwise.
      const short = (error as any)?.shortMessage ?? (error as any)?.message ?? String(error);
      console.warn(`[watchlist] [${chain.slug}] Poll failed: ${short}`);
    }
  }

  function start(): void {
    if (stopped) return;
    stopped = false;
    (async () => {
      while (!stopped) {
        await tick();
        if (!stopped) {
          await new Promise((r) => (timer = setTimeout(r, pollIntervalMs)));
        }
      }
    })();
  }

  function stop(): void {
    stopped = true;
    if (timer) clearTimeout(timer);
  }

  return { start, stop };
}
