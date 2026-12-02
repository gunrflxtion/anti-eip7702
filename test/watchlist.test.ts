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
}> = {}): PublicClient {
  return {
    getBlockNumber: overrides.getBlockNumber ?? (async () => 1000n),
    request: overrides.request ?? (async () => []),
    readContract: overrides.readContract ?? (async () => 0n),
  } as unknown as PublicClient;
}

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
    const { findings } = await scanApprovalHistory(client, WALLET, 0n, 1000n, 2000);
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
    const { findings } = await scanApprovalHistory(client, WALLET, 0n, 1000n, 2000);
    assert.strictEqual(findings.length, 0);
  });

  test('allowance is 0 now (revoked after the window) => no finding', async () => {
    const client = createMockClient({
      request: async () => [approvalLog(UNKNOWN_SPENDER, 1000n)],
      readContract: async () => 0n,
    });
    const { findings } = await scanApprovalHistory(client, WALLET, 0n, 1000n, 2000);
    assert.strictEqual(findings.length, 0);
  });

  test('allowance check fails (non-standard token) => finding kept, marked unverified', async () => {
    const client = createMockClient({
      request: async () => [approvalLog(UNKNOWN_SPENDER, 1000n)],
      readContract: async () => {
        throw new Error('no allowance function');
      },
    });
    const { findings } = await scanApprovalHistory(client, WALLET, 0n, 1000n, 2000);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].verifiedLive, false);
    assert.ok(findings[0].reason.includes('could not be verified'));
  });

  test('approval to a known sweeper => CRITICAL finding', async () => {
    const client = createMockClient({
      request: async () => [approvalLog(SWEEPER, 1000n)],
      readContract: async () => 1000n,
    });
    const { findings } = await scanApprovalHistory(client, WALLET, 0n, 1000n, 2000);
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
    assert.strictEqual((await scanApprovalHistory(revoked, WALLET, 0n, 1000n, 2000)).findings.length, 0);

    const live = createMockClient({
      request: async () => [allLog(true, 900n)],
      readContract: async () => true,
    });
    const { findings } = await scanApprovalHistory(live, WALLET, 0n, 1000n, 2000);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].kind, 'erc721-all');
  });

  test('failed chunks are counted, not hidden', async () => {
    const client = createMockClient({
      request: async () => {
        throw new Error('boom');
      },
    });
    const { findings, failedChunks } = await scanApprovalHistory(client, WALLET, 0n, 100n, 100);
    assert.strictEqual(findings.length, 0);
    assert.ok(failedChunks > 0);
  });

  test('findingToAlert maps a finding to a risky-approval alert', async () => {
    const client = createMockClient({
      request: async () => [approvalLog(UNKNOWN_SPENDER, 1000n)],
      readContract: async () => 1000n,
    });
    const { findings: [finding] } = await scanApprovalHistory(client, WALLET, 0n, 1000n, 2000);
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
