import { type PublicClient, type Address, getAddress } from 'viem';
import { recoverAuthorizationAddress } from 'viem/utils';
import type { Eip7702Alert, AlertLevel } from './types.js';
import type { AlertFacts } from './agents/types.js';
import { saveEip7702Alert } from './store.js';
import { addBounded, setBounded } from './boundedSet.js';

const DELEGATION_PREFIX = '0xef0100';

export const DENYLISTED_CALLERS: readonly string[] = [
  '0xfC3f03FF95FA11061EF57e4C2161EAE4425f9637', // real drainer from 30 Nov 2026 case (BNB Chain, 120.06 USDT drained)
  '0x7C8601d4645b93cea45F71e118A729332e6B5CA0', // Binance Oct 2026 operator (TraderTraitor; preceded by Tornado Cash withdrawals)
] as const;

export function isDenylistedCaller(address: string): boolean {
  const normalized = getAddress(address);
  return DENYLISTED_CALLERS.some((d) => getAddress(d) === normalized);
}

export const KNOWN_EXECUTORS: readonly string[] = [
  '0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD', // Uniswap Universal Router (mainnet)
  '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // Uniswap SwapRouter02 (mainnet)
  '0xE592427A0AEce92De3Edee1F18E0157C05861564', // Uniswap V3 SwapRouter (mainnet)
] as const;

export function isKnownExecutor(address: string): boolean {
  const normalized = getAddress(address);
  return KNOWN_EXECUTORS.some((e) => getAddress(e) === normalized);
}

// Known sweeper contracts from verified incident reports. Entries come ONLY
// from published cases, never guessed. P7: a delegation TO one of these is
// HIGH at detection time, even when the EOA balance is zero.
export const KNOWN_SWEEPERS: readonly string[] = [
  '0x63e842B054Bd624a465454D533C33F573e9c6fAe', // Binance Oct 2026 sweeper (deployed 29 Oct 2026 15:59 UTC; only the operator could run it)
] as const;

export function isKnownSweeper(address: string): boolean {
  const normalized = getAddress(address);
  return KNOWN_SWEEPERS.some((s) => getAddress(s) === normalized);
}

// Known good EIP-7702 delegate targets: audited smart-account
// implementations that EOAs legitimately delegate to. This list is the
// single source of truth: the agents-mode policy imports it from here,
// so the watcher and the policy can never disagree about what is
// allowlisted. Entries come ONLY from the vendors' own deployment
// lists, cross-checked with on-chain code on Ethereum mainnet
// (eth_getCode via a public RPC, 1 Dec 2026).
// A delegation to one of these is capped at LOW: mass-delegation counts,
// new-delegate signals and chain-agnostic bumps do not apply.
// Safe is NOT in this list: there is no canonical Safe singleton
// delegate address for EIP-7702 in any public source (the Safe path is
// a per-account ERC-7579 Safe account, not one delegate address).
// Coinbase Smart Wallet is NOT in this list either: its README forbids
// direct delegation to its implementation.
export const BASE_EIP7702_PROXY =
  '0x7702cb554e6bFb442cb743A7dF23154544a7176C'; // Base EIP7702Proxy, base/eip-7702-proxy v1.0.0; eth_getCode mainnet about 3.3 KB
export const METAMASK_DELEGATOR =
  '0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B'; // MetaMask EIP7702StatelessDeleGatorImpl, MetaMask/delegation-framework v1.3.0; eth_getCode mainnet about 11 KB
export const CALIBUR_V1_1 =
  '0x000000005c84F8Fd50b21CAC312528A64437030e'; // Uniswap Calibur v1.1.0, Uniswap/calibur README and Candide docs; eth_getCode mainnet about 22 KB
export const CALIBUR_V1_0 =
  '0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00'; // Uniswap Calibur v1.0.0, Uniswap/calibur README and ethereum.org Pectra guidelines; eth_getCode mainnet about 24.5 KB
export const KERNEL_V3_3 =
  '0xd6CEDDe84be40893d153Be9d467CD6aD37875b28'; // ZeroDev Kernel v3.3 implementation, ZeroDev SDK KernelVersionToAddressesMap; eth_getCode mainnet about 24.5 KB

export const KNOWN_GOOD_DELEGATES: readonly string[] = [
  BASE_EIP7702_PROXY,
  METAMASK_DELEGATOR,
  CALIBUR_V1_1,
  CALIBUR_V1_0,
  KERNEL_V3_3,
] as const;

export function isKnownGoodDelegate(address: string): boolean {
  try {
    const normalized = getAddress(address);
    return KNOWN_GOOD_DELEGATES.some((d) => getAddress(d) === normalized);
  } catch {
    return false;
  }
}

export function isDelegatedCode(code: string | null | undefined): boolean {
  return code?.startsWith(DELEGATION_PREFIX) ?? false;
}

export function parseDelegatedAddress(code: string): `0x${string}` | null {
  if (!code.startsWith(DELEGATION_PREFIX)) return null;
  const addressPart = code.slice(DELEGATION_PREFIX.length);
  if (addressPart.length !== 40) return null;
  try {
    return getAddress(`0x${addressPart}`) as `0x${string}`;
  } catch {
    return null;
  }
}

export async function checkDelegation(
  client: PublicClient,
  address: `0x${string}`
): Promise<{ delegated: boolean | null; delegate: `0x${string}` | null; code: string | null }> {
  try {
    const code = await client.getBytecode({ address });
    const delegated = isDelegatedCode(code);
    const delegate = delegated && code ? parseDelegatedAddress(code) : null;
    return { delegated, delegate, code: code ?? null };
  } catch {
    // The code could not be read (RPC down, timeout, rate limit): the
    // answer is unknown, not "not delegated". Returning false here used
    // to tell the user an address was safe exactly when the tool could
    // not tell at all.
    return { delegated: null, delegate: null, code: null };
  }
}

// On-demand check verdict, as a pure function so it can be tested
// without a live server. Rule order matches assessDelegationLevel
// exactly: the allowlist is checked FIRST. A delegation to an
// allowlisted smart-account implementation is capped at LOW, and a
// mass-delegation signal never overrides that. (Live bug found 2 Dec
// 2026: the endpoint checked the mass-delegation store first, so an
// EOA delegating to the allowlisted Base EIP7702Proxy got CRITICAL
// with a reason that quoted the allowlist text.)
export function decideCheckDelegationLevel(args: {
  delegate: string;
  hasMassDelegationAlert: boolean;
}): { level: AlertLevel; reason: string } {
  if (isKnownGoodDelegate(args.delegate)) {
    return {
      level: 'low',
      reason: `Delegate ${args.delegate} is on the allowlist of known good delegates (for example Coinbase or MetaMask wallets), so this delegation looks like a normal wallet setup and needs no action`,
    };
  }
  if (args.hasMassDelegationAlert) {
    return {
      level: 'critical',
      reason: `Mass delegation detected: ${args.delegate} has many EOAs delegating to it in a short window - mass-delegation pattern typical of drainers`,
    };
  }
  return assessDelegationLevel({
    delegate: args.delegate,
    massCount: 0,
    firstSeenRecently: true,
  });
}

export function assessDelegationLevel(args: {
  delegate: string;
  massCount: number;
  firstSeenRecently: boolean;
  massThreshold?: number;
  delegateIsExecutor?: boolean;
  delegateIsKnownSweeper?: boolean;
  chainAgnostic?: boolean;
  delegateIsKnownGood?: boolean;
}): { level: AlertLevel; reason: string } {
  const threshold = args.massThreshold ?? 3;
  let level: AlertLevel;
  let reason: string;
  if (args.delegateIsKnownGood) {
    // Allowlisted smart-account implementation: never above LOW, even
    // for mass delegation or a first sighting. A vetted delegate is not
    // a drainer signal.
    level = 'low';
    reason = 'delegate is a known good smart-account implementation (allowlisted) - mass-delegation and new-delegate signals do not apply';
  } else if (args.massCount >= threshold) {
    level = 'critical';
    reason = `${args.massCount} distinct EOAs delegated to this contract in a short window - mass-delegation pattern typical of drainers`;
  } else if (args.delegateIsKnownSweeper) {
    level = 'high';
    reason = 'delegated to a known sweeper contract (Binance Oct 2026 sweeper) - any future deposit will be forwarded automatically; this fires at delegation time, even when the EOA balance is zero';
  } else if (args.delegateIsExecutor) {
    level = 'high';
    reason = 'delegated to a generic executor (Uniswap router) - it can execute arbitrary calldata as the EOA';
  } else if (args.firstSeenRecently) {
    level = 'high';
    reason = 'delegate contract first seen in recent blocks; verification status unknown (no Etherscan key configured)';
  } else {
    level = 'medium';
    reason = 'EOA delegated to a previously seen contract';
  }
  // chainId 0 authorizations are valid on every chain, so one signed
  // authorization endangers the EOA everywhere. Raise one level, except
  // for allowlisted delegates, which stay capped at LOW.
  if (args.chainAgnostic && !args.delegateIsKnownGood) {
    if (level === 'medium') level = 'high';
    else if (level === 'high') level = 'critical';
    reason += ' - chain-agnostic authorization (chainId=0, valid on every chain)';
  }
  return { level, reason };
}

export function assessDelegatedCall(args: {
  caller: string;
  eoa: string;
  delegate: string;
  tokenOutflow: boolean;
  callerPreviouslyInteracted: boolean;
  tokenOutflowUsd?: number;
}): { level: AlertLevel; reason: string } {
  if (isDenylistedCaller(args.caller)) {
    return {
      level: 'critical',
      reason: 'caller is a known drainer (denylist, 30 Nov 2026 case)',
    };
  }
  if (args.tokenOutflow && !args.callerPreviouslyInteracted) {
    const usdPart = args.tokenOutflowUsd ? ` (~$${args.tokenOutflowUsd})` : '';
    return {
      level: 'critical',
      reason: `delegated EOA's tokens left in the same transaction as a call from a first-time caller - matches the 30 Nov 2026 drain pattern${usdPart}`,
    };
  }
  if (args.tokenOutflow && args.callerPreviouslyInteracted) {
    const usdPart = args.tokenOutflowUsd ? ` (~$${args.tokenOutflowUsd})` : '';
    return {
      level: 'high',
      reason: `delegated EOA's tokens left in a call from a previously seen caller${usdPart}`,
    };
  }
  return {
    level: 'low',
    reason: 'call to a delegated EOA with no token outflow',
  };
}

// P5. Mass authorization for ONE EOA in ONE transaction. A normal smart-wallet
// upgrade carries exactly 1 authorization. Binance, 29 Oct 2026: a single
// transaction carried 50 authorizations for Binance 14 (nonces 18914775 to
// 18914824, all to the same newly deployed sweeper) and ~$2.5B left in one call.
export const MASS_AUTH_THRESHOLD_DEFAULT = 5;

export function assessMassAuthorization(args: {
  authCount: number;
  delegateIsNew: boolean;
  massAuthThreshold?: number;
}): { level: AlertLevel; reason: string } {
  const threshold = args.massAuthThreshold ?? MASS_AUTH_THRESHOLD_DEFAULT;
  if (args.authCount >= threshold && args.delegateIsNew) {
    return {
      level: 'critical',
      reason: `${args.authCount} authorizations for one EOA in a single transaction to a newly seen delegate - mass-authorization pattern (Binance Oct 2026: 50 authorizations, sequential nonces, one sweeper)`,
    };
  }
  if (args.authCount >= threshold) {
    return {
      level: 'high',
      reason: `${args.authCount} authorizations for one EOA in a single transaction`,
    };
  }
  return {
    level: 'low',
    reason: 'single authorization for this EOA in this transaction',
  };
}

// P2. Batch-transaction phishing: a type-4 transaction authorizes a newly
// seen delegate AND moves tokens out of the EOA in the same transaction
// (Inferno Drainer, 24 May 2025, $146,551; fake-Uniswap batch cases, Aug 2025).
export function assessBatchPhishing(args: {
  delegateIsNew: boolean;
  tokenOutflow: boolean;
}): { level: AlertLevel; reason: string } {
  if (args.delegateIsNew && args.tokenOutflow) {
    return {
      level: 'critical',
      reason: 'type-4 transaction authorized a newly seen delegate and moved tokens out of the EOA in the same transaction - batch-phishing pattern (Inferno Drainer May 2025, fake-Uniswap batch cases Aug 2025)',
    };
  }
  return {
    level: 'low',
    reason: 'no batch-phishing signal: delegate already known or no outflow in the authorizing transaction',
  };
}

// P4. Generic-execute heuristic. Selector of execute(address,uint256,bytes),
// the "run any call as this account" entry point. Presence in delegate
// bytecode is a HEURISTIC only: it shows the delegate CAN execute arbitrary
// calls, not that access control is missing. The QNT reserve pool case
// (28 Apr 2026, 1,974.5 QNT) used an unguarded BatchExecutor: anyone could
// call batch(), and the delegated admin EOA made the pool treat the call as
// coming from its admin.
export const GENERIC_EXECUTE_SELECTOR = 'b61d27f6';

export function hasGenericExecuteSelector(code: string | null | undefined): boolean {
  if (!code) return false;
  return code.toLowerCase().includes(GENERIC_EXECUTE_SELECTOR);
}

export function assessExecutorExposure(args: {
  hasGenericExecute: boolean;
  executedAsAdmin: boolean;
}): { level: AlertLevel; reason: string } {
  if (args.executedAsAdmin) {
    return {
      level: 'critical',
      reason: 'a batch/execute call ran as a delegated admin - matches the QNT reserve pool case (28 Apr 2026, 1,974.5 QNT drained through an unguarded BatchExecutor)',
    };
  }
  if (args.hasGenericExecute) {
    return {
      level: 'high',
      reason: 'delegate exposes a generic execute function - if the delegated EOA is an admin/owner, any caller can act as that admin (QNT pattern, Apr 2026)',
    };
  }
  return {
    level: 'low',
    reason: 'delegate shows no generic execute entry point',
  };
}

interface DelegateStats {
  // EOA -> block where that EOA first delegated to this delegate.
  // Entries older than the sliding window are pruned whenever the
  // delegate is touched, so the map only holds in-window EOAs.
  eoaMap: Map<string, number>;
  firstSeenBlock: number | null;
}

// Amount of an ERC-20 Transfer log. A standard Transfer carries the
// amount in `data` (only from/to are indexed); some non-standard tokens
// index the amount as topics[3]. Read data first, fall back to
// topics[3] only when data is empty, zero, or unparsable. Returns 0n
// when neither source yields a usable amount.
function readTransferAmount(log: any): bigint {
  try {
    if (log.data && log.data !== '0x') {
      const fromData = BigInt(log.data);
      if (fromData > 0n) return fromData;
    }
  } catch {
    // Unparsable data: fall through to topics[3].
  }
  try {
    if (log.topics?.[3]) return BigInt(log.topics[3]);
  } catch {
    // Unparsable topic: no usable amount.
  }
  return 0n;
}

interface TrackedEoa {
  eoa: string;
  delegate: string;
}

const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MAX_TRACKED_EOAS = 50;

export function createDelegationWatcher(options: {
  client: PublicClient;
  onAlert?: (a: Eip7702Alert) => void;
  pollIntervalMs?: number;
  windowBlocks?: number;
  massThreshold?: number;
  massAuthThreshold?: number;
}): {
  start(): void;
  stop(): void;
  getDelegateStats(delegate: string): { eoaCount: number; firstSeenBlock: number | null } | null;
} {
  const {
    client,
    onAlert,
    pollIntervalMs = 12_000,
    windowBlocks = 100,
    massThreshold = 3,
    massAuthThreshold = MASS_AUTH_THRESHOLD_DEFAULT,
  } = options;

  let lastProcessedBlock: bigint | null = null;
  let lastSeenBlock: number | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const delegateStats = new Map<string, DelegateStats>();
  const seenMassAlerts = new Set<string>();
  const seenSingleAlerts = new Set<string>();
  const seenMassAuthAlerts = new Set<string>();
  const seenBatchPhishAlerts = new Set<string>();
  const seenExecutorChecked = new Set<string>();

  const trackedEoas: TrackedEoa[] = [];
  const seenCallerEoaPairs = new Set<string>();

  // Cache of delegate bytecode size, one read-only eth_getCode per
  // delegate. Size is (hex length - 2) / 2; a delegate with no code is 0.
  const bytecodeSizeCache = new Map<string, number>();

  async function getDelegateBytecodeSize(delegate: string): Promise<number> {
    const key = delegate.toLowerCase();
    const cached = bytecodeSizeCache.get(key);
    if (cached !== undefined) return cached;
    try {
      const code = await client.getBytecode({ address: delegate as `0x${string}` });
      const size = code ? Math.max(0, (code.length - 2) / 2) : 0;
      setBounded(bytecodeSizeCache, key, size);
      return size;
    } catch {
      return 0;
    }
  }

  async function buildFacts(args: { delegate: string; chainId: bigint; blockNumber: number }): Promise<AlertFacts> {
    const stats = delegateStats.get(args.delegate);
    const firstSeenBlock = stats?.firstSeenBlock ?? null;
    return {
      chainId: args.chainId,
      delegate: args.delegate,
      bytecodeSize: await getDelegateBytecodeSize(args.delegate),
      verification: isKnownGoodDelegate(args.delegate) ? 'verified' : 'unknown',
      delegateAgeBlocks: firstSeenBlock === null ? null : args.blockNumber - firstSeenBlock,
    };
  }

  // Alert emission must never kill the watcher: saving can fail
  // (disk full, a corrupt alerts file) and the callback can throw,
  // and every call site fires this without awaiting it. A rejection
  // here would be unhandled and crash the whole process under Node's
  // default unhandled-rejection behavior, so both steps are guarded
  // and failures are only logged.
  async function emitAlert(alert: Eip7702Alert): Promise<void> {
    try {
      await saveEip7702Alert(alert);
    } catch (error) {
      console.error('[eip7702] failed to save alert:', error);
    }
    try {
      if (onAlert) onAlert(alert);
    } catch (error) {
      console.error('[eip7702] alert callback failed:', error);
    }
  }

  async function processBlock(block: any): Promise<void> {
    if (!block.transactions) return;
    const blockNumber = Number(block.number);
    const windowStartBlock = blockNumber - windowBlocks + 1;
    lastSeenBlock = blockNumber;

    for (const tx of block.transactions) {
      if (tx.type === 'eip7702' && tx.authorizationList) {
        // Per-transaction bookkeeping for P2/P4/P5.
        const newAuths: { eoa: string; delegate: string; chainId: bigint }[] = [];
        const newDelegatesInTx = new Set<string>();
        const authsByEoa = new Map<string, { count: number; delegate: string; chainId: bigint }>();

        for (const auth of tx.authorizationList) {
          // Live viem data has NO `authority` field on authorization entries
          // (only address, chainId, nonce, r, s, yParity), so recover the
          // delegating EOA from the authorization signature. One malformed
          // entry must never kill the whole block, so guard per entry.
          let delegate: `0x${string}`;
          let eoa: `0x${string}`;
          try {
            delegate = getAddress(auth.address);
            eoa = auth.authority
              ? getAddress(auth.authority)
              : await recoverAuthorizationAddress({ authorization: auth });
          } catch (err) {
            console.warn('[eip7702] Skipping malformed authorization in tx', tx.hash, err);
            continue;
          }
          // chainId comes from the authorization tuple; missing means
          // the watcher chain (mainnet, 1).
          const authChainIdRaw = (auth as any)?.chainId;
          const authChainId: bigint =
            authChainIdRaw === undefined || authChainIdRaw === null ? 1n : BigInt(authChainIdRaw);
          // Sliding window: drop EOAs whose first delegation fell out
          // of the window. When nothing is left in the window the
          // delegate entry is dropped entirely, so firstSeenBlock
          // resets and a later wave is judged on its own.
          let stats = delegateStats.get(delegate);
          if (stats) {
            for (const [trackedEoa, firstBlock] of stats.eoaMap) {
              if (firstBlock < windowStartBlock) stats.eoaMap.delete(trackedEoa);
            }
            if (stats.eoaMap.size === 0) {
              delegateStats.delete(delegate);
              stats = undefined;
            }
          }
          if (!stats) {
            stats = { eoaMap: new Map(), firstSeenBlock: null };
            delegateStats.set(delegate, stats);
          }
          const isNewDelegate = stats.firstSeenBlock === null;
          if (isNewDelegate) {
            stats.firstSeenBlock = blockNumber;
            newDelegatesInTx.add(delegate);
            newAuths.push({ eoa, delegate, chainId: authChainId });
          }
          if (!stats.eoaMap.has(eoa)) stats.eoaMap.set(eoa, blockNumber);
          // "Recent" means first seen within windowBlocks of this block,
          // not "first time this process saw it". A delegate first seen
          // 150 blocks ago is not new just because it reappears now.
          const firstSeenRecently = blockNumber - (stats.firstSeenBlock ?? blockNumber) < windowBlocks;
          const massCount = stats.eoaMap.size;
          // chainId 0 means the authorization is valid on every chain.
          const chainAgnostic = authChainId === 0n;
          const delegateIsKnownGood = isKnownGoodDelegate(delegate);

          const byEoa = authsByEoa.get(eoa) ?? { count: 0, delegate, chainId: authChainId };
          byEoa.count += 1;
          authsByEoa.set(eoa, byEoa);

          const singleId = `tx:${tx.hash}:${eoa}`;
          if (!seenSingleAlerts.has(singleId)) {
            addBounded(seenSingleAlerts, singleId);
            let { level, reason } = assessDelegationLevel({
              delegate,
              massCount,
              firstSeenRecently,
              massThreshold,
              delegateIsExecutor: isKnownExecutor(delegate),
              delegateIsKnownSweeper: isKnownSweeper(delegate),
              chainAgnostic,
              delegateIsKnownGood,
            });
            // P7: a delegation to a known sweeper fires at detection time,
            // even on a zero-balance EOA. Record the balance as evidence.
            if (isKnownSweeper(delegate)) {
              try {
                const getBalance = (client as any).getBalance;
                if (typeof getBalance === 'function') {
                  const bal: bigint = await getBalance({ address: eoa });
                  reason += ` EOA balance at detection: ${bal} wei.`;
                  if (bal === 0n) {
                    reason += ' Zero balance now - classic future-deposit trap: the next deposit will be swept automatically.';
                  }
                }
              } catch {
                // Balance unavailable; level and reason already set.
              }
            }
            const facts = await buildFacts({ delegate, chainId: authChainId, blockNumber });
            void emitAlert({
              id: singleId,
              level,
              kind: 'delegation',
              eoa,
              delegate,
              reason,
              txHash: tx.hash,
              blockNumber,
              createdAt: new Date().toISOString(),
              facts,
            });
          }

          if (massCount >= massThreshold) {
            const massId = `mass:${delegate}:${windowStartBlock}`;
            if (!seenMassAlerts.has(massId)) {
              addBounded(seenMassAlerts, massId);
              const { level, reason } = assessDelegationLevel({
                delegate,
                massCount,
                firstSeenRecently: false,
                massThreshold,
                delegateIsExecutor: isKnownExecutor(delegate),
                delegateIsKnownSweeper: isKnownSweeper(delegate),
                chainAgnostic,
                delegateIsKnownGood,
              });
              void emitAlert({
                id: massId,
                level,
                kind: 'mass-delegation',
                eoa: null,
                delegate,
                reason,
                txHash: null,
                blockNumber,
                createdAt: new Date().toISOString(),
                facts: await buildFacts({ delegate, chainId: authChainId, blockNumber }),
              });
            }
          }

          const normalizedEoa = getAddress(eoa);
          const normalizedDelegate = getAddress(delegate);
          const existingIdx = trackedEoas.findIndex((t) => t.eoa === normalizedEoa);
          if (existingIdx >= 0) {
            trackedEoas[existingIdx] = { eoa: normalizedEoa, delegate: normalizedDelegate };
          } else {
            trackedEoas.unshift({ eoa: normalizedEoa, delegate: normalizedDelegate });
            if (trackedEoas.length > MAX_TRACKED_EOAS) trackedEoas.pop();
          }
        }

        // P5: many authorizations for ONE EOA inside ONE transaction.
        for (const [eoa, info] of authsByEoa) {
          const { level, reason } = assessMassAuthorization({
            authCount: info.count,
            delegateIsNew: newDelegatesInTx.has(info.delegate),
            massAuthThreshold,
          });
          if (level === 'critical' || level === 'high') {
            const id = `massauth:${tx.hash}:${eoa}`;
            if (!seenMassAuthAlerts.has(id)) {
              addBounded(seenMassAuthAlerts, id);
              void emitAlert({
                id,
                level,
                kind: 'mass-authorization',
                eoa,
                delegate: info.delegate,
                reason,
                txHash: tx.hash,
                blockNumber,
                createdAt: new Date().toISOString(),
                facts: await buildFacts({ delegate: info.delegate, chainId: info.chainId, blockNumber }),
              });
            }
          }
        }

        // P2: authorization to a newly seen delegate AND token outflow from
        // the EOA in the SAME transaction. Check the receipt logs once.
        if (newAuths.length > 0) {
          try {
            const getReceipt = (client as any).getTransactionReceipt;
            if (typeof getReceipt === 'function') {
              const receipt = await getReceipt({ hash: tx.hash });
              const logs: any[] = receipt?.logs ?? [];
              for (const { eoa, chainId } of newAuths) {
                const paddedFrom = `0x${eoa.slice(2).padStart(64, '0')}`.toLowerCase();
                const outflow = logs.some((l: any) => {
                  const topics: string[] = l.topics ?? [];
                  if (!topics[0] || topics[0].toLowerCase() !== TRANSFER_TOPIC) return false;
                  if (!topics[1] || topics[1].toLowerCase() !== paddedFrom) return false;
                  // Standard Transfer: amount lives in data, not topics[3].
                  return readTransferAmount(l) > 0n;
                });
                const { level, reason } = assessBatchPhishing({
                  delegateIsNew: true,
                  tokenOutflow: outflow,
                });
                if (level === 'critical') {
                  const id = `batchphish:${tx.hash}:${eoa}`;
                  if (!seenBatchPhishAlerts.has(id)) {
                    addBounded(seenBatchPhishAlerts, id);
                    void emitAlert({
                      id,
                      level,
                      kind: 'batch-phishing',
                      eoa,
                      delegate: newAuths.find((a) => a.eoa === eoa)?.delegate ?? '',
                      reason,
                      txHash: tx.hash,
                      blockNumber,
                      createdAt: new Date().toISOString(),
                      facts: await buildFacts({
                        delegate: newAuths.find((a) => a.eoa === eoa)?.delegate ?? '',
                        chainId,
                        blockNumber,
                      }),
                    });
                  }
                }
              }
            }
          } catch (err) {
            console.warn('[eip7702] Failed to fetch receipt for batch-phishing check', tx.hash, err);
          }
        }

        // P4: a newly seen delegate exposing a generic execute entry point.
        // One getBytecode call per new delegate; checked once per delegate.
        for (const delegate of newDelegatesInTx) {
          if (seenExecutorChecked.has(delegate)) continue;
          addBounded(seenExecutorChecked, delegate);
          try {
            const code = await client.getBytecode({ address: delegate as `0x${string}` });
            if (hasGenericExecuteSelector(code)) {
              const firstEoa = newAuths.find((a) => a.delegate === delegate)?.eoa ?? null;
              const { level, reason } = assessExecutorExposure({
                hasGenericExecute: true,
                executedAsAdmin: false,
              });
              void emitAlert({
                id: `executor:${delegate}:${firstEoa ?? 'unknown'}`,
                level,
                kind: 'executor-exposure',
                eoa: firstEoa,
                delegate,
                reason,
                txHash: tx.hash,
                blockNumber,
                createdAt: new Date().toISOString(),
              });
            }
          } catch (err) {
            console.warn('[eip7702] Failed to fetch delegate bytecode for executor check', delegate, err);
          }
        }
      }
    }
  }

  // Caller pairs are recorded AFTER the drain check for a block, so a caller
  // only counts as "previously interacted" if seen in an EARLIER block.
  // First observation in the same block as the outflow is NOT prior contact.
  function recordCallerPairs(block: any): void {
    if (!block.transactions) return;
    for (const tx of block.transactions) {
      let txFrom: string;
      let txTo: string | null = null;
      try {
        txFrom = getAddress(tx.from);
      } catch {
        continue;
      }
      if (tx.to) {
        try {
          txTo = getAddress(tx.to);
        } catch {
          txTo = null;
        }
      }
      for (const tracked of trackedEoas) {
        if (txTo === tracked.eoa) {
          addBounded(seenCallerEoaPairs, `${txFrom.toLowerCase()}:${tracked.eoa.toLowerCase()}`);
        }
      }
    }
  }

  async function checkDrainEvents(blockNumber: bigint): Promise<void> {
    if (trackedEoas.length === 0) return;

    try {
      const eoaAddresses = trackedEoas.map((t) => t.eoa);

      const logs = await client.getLogs({
        fromBlock: blockNumber,
        toBlock: blockNumber,
        topics: [
          TRANSFER_TOPIC,
          eoaAddresses.map((addr) => `0x${addr.slice(2).padStart(64, '0')}`) as `0x${string}`[],
        ],
      } as any);

      for (const log of logs) {
        const txHash = log.transactionHash;
        if (!txHash) continue;

        let tx;
        try {
          tx = await client.getTransaction({ hash: txHash });
        } catch (err) {
          console.warn('[eip7702] Failed to fetch transaction', txHash, err);
          continue;
        }

        if (!tx) continue;

        const caller = getAddress(tx.from);
        const eoaTopic = log.topics[1];
        if (!eoaTopic) continue;
        const eoa = getAddress(`0x${eoaTopic.slice(-40)}`);
        const tracked = trackedEoas.find((t) => t.eoa === eoa);
        if (!tracked) continue;

        // A standard ERC-20 Transfer carries the amount in `data` (only
        // from/to are indexed). Some non-standard tokens index the amount
        // as topics[3]; accept that too. Skip logs emitted by the EOA
        // itself: delegated code runs in the EOA's context, so its own logs
        // carry address == eoa and are not token transfers out.
        const tokenContract = getAddress(log.address);
        if (tokenContract === eoa) continue;
        const value = readTransferAmount(log);

        const pairKey = `${caller.toLowerCase()}:${eoa.toLowerCase()}`;
        const callerPreviouslyInteracted = seenCallerEoaPairs.has(pairKey);

        const { level, reason } = assessDelegatedCall({
          caller,
          eoa,
          delegate: tracked.delegate,
          tokenOutflow: value > 0n,
          callerPreviouslyInteracted,
        });

        if (level === 'critical' || level === 'high') {
          const alertId = `drain:${txHash}:${eoa}`;
          void emitAlert({
            id: alertId,
            level,
            kind: 'delegated-eoa',
            eoa,
            delegate: tracked.delegate,
            reason: `${reason} (token: ${tokenContract}, value: ${value})`,
            txHash,
            blockNumber: Number(blockNumber),
            createdAt: new Date().toISOString(),
          });
        }
      }
    } catch (err) {
      console.warn('[eip7702] Failed to get logs for drain detection', err);
    }
  }

  // After a long RPC outage the watcher would otherwise try to catch up
  // on every missed block in one tick. Cap the work per tick; the next
  // tick continues where this one stopped, so recovery is gradual
  // instead of one long burst of getBlock calls.
  const MAX_CATCHUP_BLOCKS = 100;

  async function tick(): Promise<void> {
    try {
      const head = await client.getBlockNumber({ cacheTime: 0 });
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
        try {
          const block = await client.getBlock({ blockNumber: bn, includeTransactions: true });
          if (block) {
            await processBlock(block);
            await checkDrainEvents(bn);
            recordCallerPairs(block);
          }
        } catch (err) {
          console.warn('[eip7702] Failed to fetch block', bn, err);
        }
        processedUpTo = bn;
      }
      lastProcessedBlock = processedUpTo;
    } catch (err) {
      console.warn('[eip7702] Poll failed', err);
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

  function getDelegateStats(delegate: string): { eoaCount: number; firstSeenBlock: number | null } | null {
    const normalized = getAddress(delegate);
    const stats = delegateStats.get(normalized);
    if (!stats) return null;
    // eoaCount counts only EOAs whose first delegation is inside the
    // current window. Before any block is seen, count everything.
    const windowStartBlock = lastSeenBlock === null ? -Infinity : lastSeenBlock - windowBlocks + 1;
    let eoaCount = 0;
    for (const firstBlock of stats.eoaMap.values()) {
      if (firstBlock >= windowStartBlock) eoaCount++;
    }
    return { eoaCount, firstSeenBlock: stats.firstSeenBlock };
  }

  return { start, stop, getDelegateStats };
}
