import { test, describe } from 'node:test';
import assert from 'node:assert';
import { getAddress } from 'viem';
import {
  parseWatchWallets,
  assessApproval,
  revokeLinks,
  revokeInstruction,
  scanApprovalHistory,
  createWatchlistWatcher,
  findingToAlert,
  APPROVAL_TOPIC,
  APPROVAL_FOR_ALL_TOPIC,
  TRANSFER_TOPIC,
} from '../src/watchlist.js';
import { decideCheckDelegationLevel, BASE_EIP7702_PROXY, KNOWN_SWEEPERS } from '../src/eip7702Alert.js';
import type { PublicClient, Eip7702Alert } from '../src/types.js';
import type { WatchlistFinding } from '../src/watchlist.js';
import { CHAINS } from '../src/chains.js';

const ETH = CHAINS[0];

const WALLET = '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09';
const TOKEN = '0xdAC17F958D2ee523a2206206994597C13D831ec7';
const UNKNOWN_SPENDER = '0x1111111111111111111111111111111111111111';
const SWEEPER = KNOWN_SWEEPERS[0];
const ROUTER = '0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD';

function padded(address: string): string {
  return `0x${address.slice(2).padStart(64, '0')}`;
}

// The watchlist reads logs through client.request (raw eth_getLogs):
// viem 2.58's getLogs action silently drops a raw `topics` array, so
// tests mock `request` and check its params the same way the code does.
function createMockClient(overrides: Partial<{
  getBlockNumber: () => Promise<bigint>;
  request: (args: any) => Promise<any>;
  readContract: (args: any) => Promise<any>;
  getBytecode: (args: any) => Promise<any>;
}> = {}): PublicClient {
  return {
    getBlockNumber: overrides.getBlockNumber ?? (async () => 1000n),
    request: overrides.request ?? (async () => []),
    readContract: overrides.readContract ?? (async () => 0n),
    getBytecode: overrides.getBytecode ?? (async () => '0x'),
  } as unknown as PublicClient;
}

describe('event topic constants', () => {
  test('topics equal the known keccak256 event signatures', () => {
    // Hardcoded literals on purpose: the mocks below build logs from
    // these same constants, so a typo here passes every other test
    // while the live scan stays blind. Found live 2 Dec 2026: the
    // ApprovalForAll tail was wrong, so no ApprovalForAll event ever
    // matched and the history scan only ever saw ERC-20 approvals.
    assert.strictEqual(
      APPROVAL_TOPIC,
      '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925',
    );
    assert.strictEqual(
      APPROVAL_FOR_ALL_TOPIC,
      '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31',
    );
    assert.strictEqual(
      TRANSFER_TOPIC,
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
    );
  });
});

describe('parseWatchWallets', () => {
  test('parses comma-separated checksummed addresses', () => {
    const out = parseWatchWallets(`${WALLET.toLowerCase()}, 0x2222222222222222222222222222222222222222`);
    assert.strictEqual(out.length, 2);
    assert.strictEqual(out[0], getAddress(WALLET));
  });
  test('returns [] for undefined or empty', () => {
    assert.deepStrictEqual(parseWatchWallets(undefined), []);
    assert.deepStrictEqual(parseWatchWallets(''), []);
    assert.deepStrictEqual(parseWatchWallets('   '), []);
  });
  test('skips invalid entries and dedupes case-insensitively', () => {
    const out = parseWatchWallets(`${WALLET}, ${WALLET.toLowerCase()}, not-an-address`);
    assert.deepStrictEqual(out, [getAddress(WALLET)]);
  });
});

describe('assessApproval', () => {
  test('known sweeper spender => CRITICAL', () => {
    const r = assessApproval({ spender: SWEEPER, kind: 'erc20' });
    assert.strictEqual(r.level, 'critical');
    assert.ok(r.reason.includes('sweeper'));
  });
  test('allowlisted delegate spender => LOW', () => {
    const r = assessApproval({ spender: BASE_EIP7702_PROXY, kind: 'erc20' });
    assert.strictEqual(r.level, 'low');
  });
  test('known Uniswap router spender => LOW', () => {
    const r = assessApproval({ spender: ROUTER, kind: 'erc20' });
    assert.strictEqual(r.level, 'low');
  });
  test('unverified spender => HIGH', () => {
    const r = assessApproval({ spender: UNKNOWN_SPENDER, kind: 'erc20' });
    assert.strictEqual(r.level, 'high');
    assert.ok(r.reason.includes('unverified'));
  });
});

describe('revoke links', () => {
  test('revokeInstruction names the wallet, token, spender and both links', () => {
    const text = revokeInstruction(WALLET, TOKEN, UNKNOWN_SPENDER);
    const links = revokeLinks(WALLET);
    assert.ok(text.includes(links.revokeCash));
    assert.ok(text.includes(links.etherscan));
    assert.ok(text.includes(TOKEN));
    assert.ok(text.includes(UNKNOWN_SPENDER));
    assert.ok(text.includes('Revoke as soon as possible'));
  });
});

describe('decideCheckDelegationLevel (live bug, 2 Dec 2026)', () => {
  test('allowlisted delegate + mass-delegation signal => LOW, never CRITICAL', () => {
    const r = decideCheckDelegationLevel({ delegate: BASE_EIP7702_PROXY, hasMassDelegationAlert: true });
    assert.strictEqual(r.level, 'low');
    assert.ok(r.reason.includes('allowlist'));
  });
  test('unknown delegate + mass-delegation signal => CRITICAL', () => {
    const r = decideCheckDelegationLevel({ delegate: UNKNOWN_SPENDER, hasMassDelegationAlert: true });
    assert.strictEqual(r.level, 'critical');
  });
  test('unknown delegate, no mass signal => HIGH (fresh/unverified)', () => {
    const r = decideCheckDelegationLevel({ delegate: UNKNOWN_SPENDER, hasMassDelegationAlert: false });
    assert.strictEqual(r.level, 'high');
  });
});

describe('scanApprovalHistory', () => {
  function approvalLog(spender: string, value: bigint, blockNumber = 900n, txHash = `0x${'11'.repeat(32)}`): any {
    return {
      address: TOKEN,
      topics: [APPROVAL_TOPIC, padded(WALLET), padded(spender)],
      data: `0x${value.toString(16).padStart(64, '0')}`,
      blockNumber,
      transactionHash: txHash,
    };
  }

  test('live ERC-20 approval to an unverified spender => HIGH finding with revoke instruction', async () => {
    const client = createMockClient({
      request: async () => [approvalLog(UNKNOWN_SPENDER, 1000n)],
      readContract: async () => 1000n,
    });
    const { findings } = await scanApprovalHistory(client, ETH, WALLET, 0n, 1000n, 2000);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].level, 'high');
    assert.strictEqual(findings[0].token, getAddress(TOKEN));
    assert.strictEqual(findings[0].spender, getAddress(UNKNOWN_SPENDER));
    assert.strictEqual(findings[0].verifiedLive, true);
    assert.ok(findings[0].reason.includes('revoke.cash'));
  });

  test('approval later revoked in history (value 0 latest) => no finding', async () => {
    const client = createMockClient({
      request: async () => [
        approvalLog(UNKNOWN_SPENDER, 1000n, 900n),
        approvalLog(UNKNOWN_SPENDER, 0n, 950n),
      ],
      readContract: async () => 0n,
    });
    const { findings } = await scanApprovalHistory(client, ETH, WALLET, 0n, 1000n, 2000);
    assert.strictEqual(findings.length, 0);
  });

  test('allowance is 0 now (revoked after the window) => no finding', async () => {
    const client = createMockClient({
      request: async () => [approvalLog(UNKNOWN_SPENDER, 1000n)],
      readContract: async () => 0n,
    });
    const { findings } = await scanApprovalHistory(client, ETH, WALLET, 0n, 1000n, 2000);
    assert.strictEqual(findings.length, 0);
  });

  test('allowance check fails (non-standard token) => finding kept, marked unverified', async () => {
    const client = createMockClient({
      request: async () => [approvalLog(UNKNOWN_SPENDER, 1000n)],
      readContract: async () => {
        throw new Error('no allowance function');
      },
    });
    const { findings } = await scanApprovalHistory(client, ETH, WALLET, 0n, 1000n, 2000);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].verifiedLive, false);
    assert.ok(findings[0].reason.includes('could not be verified'));
  });

  test('approval to a known sweeper => CRITICAL finding', async () => {
    const client = createMockClient({
      request: async () => [approvalLog(SWEEPER, 1000n)],
      readContract: async () => 1000n,
    });
    const { findings } = await scanApprovalHistory(client, ETH, WALLET, 0n, 1000n, 2000);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].level, 'critical');
  });

  test('ApprovalForAll revoked (false) => no finding; approved (true) + live => finding', async () => {
    const allLog = (approved: boolean, blockNumber = 900n): any => ({
      address: TOKEN,
      topics: [APPROVAL_FOR_ALL_TOPIC, padded(WALLET), padded(UNKNOWN_SPENDER)],
      data: `0x${(approved ? 1n : 0n).toString(16).padStart(64, '0')}`,
      blockNumber,
      transactionHash: `0x${'22'.repeat(32)}`,
    });
    const revoked = createMockClient({
      request: async () => [allLog(true, 900n), allLog(false, 950n)],
      readContract: async () => false,
    });
    assert.strictEqual((await scanApprovalHistory(revoked, ETH, WALLET, 0n, 1000n, 2000)).findings.length, 0);

    const live = createMockClient({
      request: async () => [allLog(true, 900n)],
      readContract: async () => true,
    });
    const { findings } = await scanApprovalHistory(live, ETH, WALLET, 0n, 1000n, 2000);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].kind, 'erc721-all');
  });

  test('failed chunks are counted, not hidden', async () => {
    const client = createMockClient({
      request: async () => {
        throw new Error('boom');
      },
    });
    const { findings, failedChunks } = await scanApprovalHistory(client, ETH, WALLET, 0n, 100n, 100);
    assert.strictEqual(findings.length, 0);
    assert.ok(failedChunks > 0);
  });

  test('findingToAlert maps a finding to a risky-approval alert', async () => {
    const client = createMockClient({
      request: async () => [approvalLog(UNKNOWN_SPENDER, 1000n)],
      readContract: async () => 1000n,
    });
    const { findings: [finding] } = await scanApprovalHistory(client, ETH, WALLET, 0n, 1000n, 2000);
    const alert = findingToAlert(finding);
    assert.strictEqual(alert.kind, 'risky-approval');
    assert.strictEqual(alert.eoa, WALLET);
    assert.strictEqual(alert.delegate, getAddress(UNKNOWN_SPENDER));
    assert.strictEqual(alert.level, 'high');
    assert.ok(alert.reason.includes('revoke.cash'));
  });
});

describe('createWatchlistWatcher (live)', () => {
  test('fresh risky approval in a new block fires onFinding + onAlert', async () => {
    const targetBlock = 1001n;
    const log = {
      address: TOKEN,
      topics: [APPROVAL_TOPIC, padded(WALLET), padded(UNKNOWN_SPENDER)],
      data: `0x${(1000n).toString(16).padStart(64, '0')}`,
      blockNumber: targetBlock,
      transactionHash: `0x${'33'.repeat(32)}`,
    };
    let tickCount = 0;
    const client = createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        return tickCount === 1 ? 1000n : targetBlock;
      },
      request: async ({ params }: any) => (BigInt(params[0].fromBlock) === targetBlock ? [log] : []),
    });
    const findings: WatchlistFinding[] = [];
    const alerts: Eip7702Alert[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onFinding: (f) => findings.push(f),
      onAlert: (a) => alerts.push(a),
    });
    watcher.start();
    const deadline = Date.now() + 5000;
    while (findings.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].level, 'high');
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual(alerts[0].kind, 'risky-approval');
  });

  test('approval to an allowlisted delegate fires nothing', async () => {
    const targetBlock = 1001n;
    const log = {
      address: TOKEN,
      topics: [APPROVAL_TOPIC, padded(WALLET), padded(BASE_EIP7702_PROXY)],
      data: `0x${(1000n).toString(16).padStart(64, '0')}`,
      blockNumber: targetBlock,
      transactionHash: `0x${'44'.repeat(32)}`,
    };
    let tickCount = 0;
    const client = createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        return tickCount === 1 ? 1000n : targetBlock;
      },
      request: async ({ params }: any) => (BigInt(params[0].fromBlock) === targetBlock ? [log] : []),
    });
    const findings: WatchlistFinding[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onFinding: (f) => findings.push(f),
    });
    watcher.start();
    await new Promise((r) => setTimeout(r, 150));
    watcher.stop();
    assert.strictEqual(findings.length, 0);
  });

  test('token transfer out to a known sweeper fires a CRITICAL risky-transfer alert', async () => {
    const targetBlock = 1001n;
    const log = {
      address: TOKEN,
      topics: [TRANSFER_TOPIC, padded(WALLET), padded(SWEEPER)],
      data: `0x${(500n).toString(16).padStart(64, '0')}`,
      blockNumber: targetBlock,
      transactionHash: `0x${'55'.repeat(32)}`,
    };
    let tickCount = 0;
    const client = createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        return tickCount === 1 ? 1000n : targetBlock;
      },
      request: async ({ params }: any) => (BigInt(params[0].fromBlock) === targetBlock ? [log] : []),
    });
    const alerts: Eip7702Alert[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onAlert: (a) => alerts.push(a),
    });
    watcher.start();
    const deadline = Date.now() + 5000;
    while (alerts.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual(alerts[0].kind, 'risky-transfer');
    assert.strictEqual(alerts[0].level, 'critical');
    assert.strictEqual(alerts[0].delegate, getAddress(SWEEPER));
  });
});

describe('createWatchlistWatcher movements (tx + NFT alerts)', () => {
  // Topic-aware mock: returns the log only for queries whose topic0
  // list includes the log's topic0 (the real RPC filters by topic).
  function topicAwareClient(targetBlock: bigint, log: any): any {
    let tickCount = 0;
    return createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        return tickCount === 1 ? 1000n : targetBlock;
      },
      request: async ({ params }: any) => {
        if (BigInt(params[0].fromBlock) !== targetBlock) return [];
        const topic0 = params[0].topics?.[0];
        const wanted = Array.isArray(topic0) ? topic0 : [topic0];
        return wanted.includes(log.topics[0]) ? [log] : [];
      },
    });
  }

  test('token transfer IN fires one high tx-alert', async () => {
    const targetBlock = 1001n;
    const log = {
      address: TOKEN,
      topics: [TRANSFER_TOPIC, padded(UNKNOWN_SPENDER), padded(WALLET)],
      data: `0x${(120_000000n).toString(16).padStart(64, '0')}`,
      blockNumber: targetBlock,
      transactionHash: `0x${'66'.repeat(32)}`,
    };
    const alerts: Eip7702Alert[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client: topicAwareClient(targetBlock, log),
      wallets: [WALLET],
      pollIntervalMs: 10,
      onAlert: (a) => alerts.push(a),
    });
    watcher.start();
    const deadline = Date.now() + 5000;
    while (alerts.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual(alerts[0].kind, 'tx-alert');
    assert.strictEqual(alerts[0].level, 'high');
    assert.ok(alerts[0].detail?.startsWith('transfer in ·'));
    assert.ok(alerts[0].id.startsWith('tx-alert:ethereum:'));
    assert.strictEqual(alerts[0].chain, 'ethereum');
  });

  test('ERC-721 transfer out fires one nft-transfer alert', async () => {
    const targetBlock = 1001n;
    const log = {
      address: TOKEN,
      topics: [
        TRANSFER_TOPIC,
        padded(WALLET),
        padded(UNKNOWN_SPENDER),
        padded('0x000000000000000000000000000000000000007b'),
      ],
      data: '0x',
      blockNumber: targetBlock,
      transactionHash: `0x${'77'.repeat(32)}`,
    };
    const alerts: Eip7702Alert[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client: topicAwareClient(targetBlock, log),
      wallets: [WALLET],
      pollIntervalMs: 10,
      onAlert: (a) => alerts.push(a),
    });
    watcher.start();
    const deadline = Date.now() + 5000;
    while (alerts.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual(alerts[0].kind, 'nft-transfer');
    assert.strictEqual(alerts[0].level, 'high');
    assert.ok(alerts[0].detail?.startsWith('NFT #123 out ·'));
  });

  test('same-tx out + in pair reaches onSwapCandidate', async () => {
    const targetBlock = 1001n;
    const tokenB = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
    const outLog = {
      address: TOKEN,
      topics: [TRANSFER_TOPIC, padded(WALLET), padded(UNKNOWN_SPENDER)],
      data: `0x${(120_000000n).toString(16).padStart(64, '0')}`,
      blockNumber: targetBlock,
      transactionHash: `0x${'88'.repeat(32)}`,
    };
    const inLog = {
      address: tokenB,
      topics: [TRANSFER_TOPIC, padded(UNKNOWN_SPENDER), padded(WALLET)],
      data: `0x${(1n).toString(16).padStart(64, '0')}`,
      blockNumber: targetBlock,
      transactionHash: `0x${'88'.repeat(32)}`,
    };
    let tickCount = 0;
    const client = createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        return tickCount === 1 ? 1000n : targetBlock;
      },
      request: async ({ params }: any) => {
        if (BigInt(params[0].fromBlock) !== targetBlock) return [];
        // Out-query (topic1 = wallet) returns the out-log; in-query
        // (topic2 = wallet) returns the in-log.
        const topics = params[0].topics as any[];
        if (topics[1] && topics[1].includes(padded(WALLET))) return [outLog];
        if (topics[2] && topics[2].includes(padded(WALLET))) return [inLog];
        return [];
      },
    });
    const swaps: any[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onSwapCandidate: (s) => swaps.push(s),
    });
    watcher.start();
    const deadline = Date.now() + 5000;
    while (swaps.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();
    assert.strictEqual(swaps.length, 1);
    assert.strictEqual(swaps[0].tokenOut, TOKEN);
    assert.strictEqual(swaps[0].tokenIn, tokenB);
    assert.strictEqual(swaps[0].chain, 'ethereum');
  });
});

  test('two different tokens out in one tx fire two distinct tx-alerts', async () => {
    const targetBlock = 1001n;
    const tokenB = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2';
    const txHash = `0x${'99'.repeat(32)}`;
    const logA = {
      address: TOKEN,
      topics: [TRANSFER_TOPIC, padded(WALLET), padded(UNKNOWN_SPENDER)],
      data: `0x${(100n).toString(16).padStart(64, '0')}`,
      blockNumber: targetBlock,
      transactionHash: txHash,
    };
    const logB = {
      address: tokenB,
      topics: [TRANSFER_TOPIC, padded(WALLET), padded(UNKNOWN_SPENDER)],
      data: `0x${(2n).toString(16).padStart(64, '0')}`,
      blockNumber: targetBlock,
      transactionHash: txHash,
    };
    let tickCount = 0;
    const client = createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        return tickCount === 1 ? 1000n : targetBlock;
      },
      request: async ({ params }: any) => {
        if (BigInt(params[0].fromBlock) !== targetBlock) return [];
        // Only the out-query (topic1 = wallet) returns the logs.
        const topics = params[0].topics as any[];
        if (topics[1] && topics[1].includes(padded(WALLET))) return [logA, logB];
        return [];
      },
    });
    const alerts: Eip7702Alert[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onAlert: (a) => alerts.push(a),
    });
    watcher.start();
    const deadline = Date.now() + 5000;
    while (alerts.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();
    assert.strictEqual(alerts.length, 2);
    assert.strictEqual(alerts[0].kind, 'tx-alert');
    assert.strictEqual(alerts[1].kind, 'tx-alert');
    assert.notStrictEqual(alerts[0].id, alerts[1].id);
  });

describe('locked-wallet delegation auto-detect', () => {
  const DELEGATED_CODE = `0xef0100${UNKNOWN_SPENDER.slice(2)}`;
  const ALLOWLIST_CODE = `0xef0100${BASE_EIP7702_PROXY.slice(2)}`;

  test('wallet delegated to an unknown delegate fires one delegation alert', async () => {
    const client = createMockClient({ getBytecode: async () => DELEGATED_CODE });
    const alerts: Eip7702Alert[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onAlert: (a) => alerts.push(a),
    });
    watcher.start();
    const deadline = Date.now() + 5000;
    while (alerts.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();
    assert.strictEqual(alerts.length, 1);
    assert.strictEqual(alerts[0].kind, 'delegation');
    assert.strictEqual(alerts[0].level, 'high');
    assert.ok(alerts[0].id.startsWith('delegation:ethereum:'));
    assert.strictEqual(alerts[0].chain, 'ethereum');
    assert.ok(alerts[0].detail?.startsWith('delegation · delegate 0x'));
    assert.strictEqual(alerts[0].eoa, WALLET);
  });

  test('same delegation does not re-notify on later ticks', async () => {
    const client = createMockClient({ getBytecode: async () => DELEGATED_CODE });
    const alerts: Eip7702Alert[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onAlert: (a) => alerts.push(a),
    });
    watcher.start();
    await new Promise((r) => setTimeout(r, 300));
    watcher.stop();
    assert.strictEqual(alerts.length, 1);
  });

  test('delegation to an allowlisted delegate fires nothing', async () => {
    const client = createMockClient({ getBytecode: async () => ALLOWLIST_CODE });
    const alerts: Eip7702Alert[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onAlert: (a) => alerts.push(a),
    });
    watcher.start();
    await new Promise((r) => setTimeout(r, 200));
    watcher.stop();
    assert.strictEqual(alerts.length, 0);
  });

  test('delegate change fires a second alert', async () => {
    let code = DELEGATED_CODE;
    const client = createMockClient({ getBytecode: async () => code });
    const alerts: Eip7702Alert[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onAlert: (a) => alerts.push(a),
    });
    watcher.start();
    const first = Date.now() + 5000;
    while (alerts.length < 1 && Date.now() < first) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.strictEqual(alerts.length, 1);
    // Change the delegate: the next periodic check (every 5th tick)
    // must fire a second alert for the new delegate.
    const OTHER = '0x2222222222222222222222222222222222222222';
    code = `0xef0100${OTHER.slice(2)}`;
    const second = Date.now() + 5000;
    while (alerts.length < 2 && Date.now() < second) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();
    assert.strictEqual(alerts.length, 2);
    assert.ok(alerts[1].id.endsWith(OTHER.toLowerCase()));
  });

  test('wallet not delegated fires nothing', async () => {
    const client = createMockClient({ getBytecode: async () => '0x' });
    const alerts: Eip7702Alert[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onAlert: (a) => alerts.push(a),
    });
    watcher.start();
    await new Promise((r) => setTimeout(r, 200));
    watcher.stop();
    assert.strictEqual(alerts.length, 0);
  });
});

describe('failed block retry (P0-3, review 2 Dec 2026)', () => {
  test('a block whose log query fails is retried on the next tick, not skipped', async () => {
    const targetBlock = 1001n;
    const log = {
      address: TOKEN,
      topics: [APPROVAL_TOPIC, padded(WALLET), padded(UNKNOWN_SPENDER)],
      data: `0x${(1000n).toString(16).padStart(64, '0')}`,
      blockNumber: targetBlock,
      transactionHash: `0x${'66'.repeat(32)}`,
    };
    let tickCount = 0;
    let requestCalls = 0;
    const client = createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        return tickCount === 1 ? 1000n : targetBlock;
      },
      request: async ({ params }: any) => {
        requestCalls++;
        // The first tick's main query fails all 4 fetchLogs attempts
        // (transient RPC failure). The next tick must retry the same
        // block and see the log; the old code marked the block
        // processed anyway and the approval was lost forever.
        if (requestCalls <= 4) throw new Error('RPC Request failed');
        const topics = params[0].topics;
        const isMainQuery =
          Array.isArray(topics?.[0]) && topics[0].includes(APPROVAL_TOPIC);
        return isMainQuery && BigInt(params[0].fromBlock) === targetBlock ? [log] : [];
      },
    });
    const findings: WatchlistFinding[] = [];
    const watcher = createWatchlistWatcher({
      chain: ETH,
      client,
      wallets: [WALLET],
      pollIntervalMs: 10,
      onFinding: (f) => findings.push(f),
    });
    watcher.start();
    const deadline = Date.now() + 15000;
    while (findings.length < 1 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].level, 'high');
  });
});
