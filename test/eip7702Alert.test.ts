import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import {
  isDelegatedCode,
  parseDelegatedAddress,
  checkDelegation,
  assessDelegationLevel,
  assessDelegatedCall,
  isDenylistedCaller,
  DENYLISTED_CALLERS,
  isKnownExecutor,
  KNOWN_EXECUTORS,
  isKnownSweeper,
  KNOWN_SWEEPERS,
  KNOWN_GOOD_DELEGATES,
  isKnownGoodDelegate,
  assessMassAuthorization,
  assessBatchPhishing,
  hasGenericExecuteSelector,
  assessExecutorExposure,
  createDelegationWatcher,
} from '../src/eip7702Alert.js';
import type { PublicClient, Eip7702Alert } from '../src/types.js';
import { loadEip7702Alerts } from '../src/store.js';
import { getAddress } from 'viem';

const DELEGATION_PREFIX = '0xef0100';
const VICTIM_EOA = '0xD1a8b5B354Efa117b55b26e9682988009E948128';
const ATTACKER = '0xfC3f03FF95FA11061EF57e4C2161EAE4425f9637';
const UNIVERSAL_ROUTER = '0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD';
const USDT_ADDRESS = '0xdAC17F958D2ee523a2206206994597C13D831ec7';

function createMockClient(overrides: Partial<{
  getBytecode: () => Promise<string | null>;
  getBlockNumber: () => Promise<bigint>;
  getBlock: (args: { blockNumber: bigint; includeTransactions: boolean }) => Promise<any>;
  getLogs: () => Promise<any[]>;
  getTransaction: (args: { hash: string }) => Promise<any>;
  getTransactionReceipt: (args: { hash: string }) => Promise<any>;
  getBalance: (args: { address: string }) => Promise<bigint>;
}> = {}): PublicClient {
  return {
    getBytecode: overrides.getBytecode ?? (async () => null),
    getBlockNumber: overrides.getBlockNumber ?? (async () => 1000n),
    getBlock: overrides.getBlock ?? (async () => ({ number: 1000n, transactions: [] })),
    getLogs: overrides.getLogs ?? (async () => []),
    getTransaction: overrides.getTransaction ?? (async () => null),
    getTransactionReceipt: overrides.getTransactionReceipt ?? (async () => null),
    getBalance: overrides.getBalance ?? (async () => 0n),
  } as unknown as PublicClient;
}

describe('eip7702Alert - base functions', () => {
  describe('isDelegatedCode', () => {
    test('returns true for valid delegation prefix', () => {
      assert.strictEqual(isDelegatedCode(`${DELEGATION_PREFIX}${('00'.repeat(20))}`), true);
    });
    test('returns false for plain EOA code', () => {
      assert.strictEqual(isDelegatedCode('0x'), false);
      assert.strictEqual(isDelegatedCode('0x1234'), false);
    });
    test('returns false for empty/null/undefined', () => {
      assert.strictEqual(isDelegatedCode(''), false);
      assert.strictEqual(isDelegatedCode(null), false);
      assert.strictEqual(isDelegatedCode(undefined), false);
    });
  });

  describe('parseDelegatedAddress', () => {
    test('returns checksummed address for valid delegation code', () => {
      const addr = '0x1234567890123456789012345678901234567890';
      const code = `${DELEGATION_PREFIX}${addr.slice(2)}`;
      const result = parseDelegatedAddress(code);
      assert.strictEqual(result, getAddress(addr));
    });
    test('returns null for invalid prefix', () => {
      assert.strictEqual(parseDelegatedAddress('0x1234'), null);
    });
    test('returns null for wrong address length', () => {
      const code = `${DELEGATION_PREFIX}${'00'.repeat(19)}`;
      assert.strictEqual(parseDelegatedAddress(code), null);
    });
  });

  describe('checkDelegation', () => {
    test('returns delegated=false for normal EOA', async () => {
      const client = createMockClient({
        getBytecode: async () => '0x',
      });
      const result = await checkDelegation(client, '0x1234567890123456789012345678901234567890');
      assert.strictEqual(result.delegated, false);
      assert.strictEqual(result.delegate, null);
    });
    test('returns delegated=true with delegate for delegated EOA', async () => {
      const delegate = '0x3fC91A3afd70395Cd496C647d5a6CC9D4B2b7FAD';
      const client = createMockClient({
        getBytecode: async () => `${DELEGATION_PREFIX}${delegate.slice(2)}`,
      });
      const result = await checkDelegation(client, VICTIM_EOA);
      assert.strictEqual(result.delegated, true);
      assert.strictEqual(result.delegate, delegate);
    });
    test('returns delegated=null when the code cannot be read, never false', async () => {
      const client = createMockClient({
        getBytecode: async () => {
          throw new Error('RPC unavailable');
        },
      });
      const result = await checkDelegation(client, VICTIM_EOA);
      assert.strictEqual(result.delegated, null);
      assert.strictEqual(result.delegate, null);
    });
  });

  describe('assessDelegationLevel', () => {
    test('returns critical when massCount >= threshold', () => {
      const result = assessDelegationLevel({
        delegate: UNIVERSAL_ROUTER,
        massCount: 3,
        firstSeenRecently: false,
        massThreshold: 3,
      });
      assert.strictEqual(result.level, 'critical');
      assert.ok(result.reason.includes('mass-delegation'));
    });
    test('returns high when delegateIsExecutor is true', () => {
      const result = assessDelegationLevel({
        delegate: UNIVERSAL_ROUTER,
        massCount: 1,
        firstSeenRecently: false,
        massThreshold: 3,
        delegateIsExecutor: true,
      });
      assert.strictEqual(result.level, 'high');
      assert.ok(result.reason.includes('generic executor'));
    });
    test('returns high when firstSeenRecently is true', () => {
      const result = assessDelegationLevel({
        delegate: '0x1111111111111111111111111111111111111111',
        massCount: 1,
        firstSeenRecently: true,
        massThreshold: 3,
      });
      assert.strictEqual(result.level, 'high');
      assert.ok(result.reason.includes('first seen'));
    });
    test('returns medium otherwise', () => {
      const result = assessDelegationLevel({
        delegate: '0x1111111111111111111111111111111111111111',
        massCount: 1,
        firstSeenRecently: false,
        massThreshold: 3,
      });
      assert.strictEqual(result.level, 'medium');
    });
  });

  describe('DENYLISTED_CALLERS and isDenylistedCaller', () => {
    test('DENYLISTED_CALLERS contains the known drainer', () => {
      assert.ok(DENYLISTED_CALLERS.includes(ATTACKER));
    });
    test('isDenylistedCaller returns true for denylisted address (case-insensitive)', () => {
      assert.strictEqual(isDenylistedCaller(ATTACKER), true);
      assert.strictEqual(isDenylistedCaller(ATTACKER.toLowerCase()), true);
    });
    test('isDenylistedCaller returns false for non-denylisted address', () => {
      assert.strictEqual(isDenylistedCaller(VICTIM_EOA), false);
      assert.strictEqual(isDenylistedCaller('0x1111111111111111111111111111111111111111'), false);
    });
  });

  describe('KNOWN_EXECUTORS and isKnownExecutor', () => {
    test('KNOWN_EXECUTORS contains three Uniswap routers', () => {
      assert.strictEqual(KNOWN_EXECUTORS.length, 3);
      assert.ok(KNOWN_EXECUTORS.includes(UNIVERSAL_ROUTER));
    });
    test('isKnownExecutor returns true for known executors (case-insensitive)', () => {
      assert.strictEqual(isKnownExecutor(UNIVERSAL_ROUTER), true);
      assert.strictEqual(isKnownExecutor(UNIVERSAL_ROUTER.toLowerCase()), true);
    });
    test('isKnownExecutor returns false for unknown address', () => {
      assert.strictEqual(isKnownExecutor(VICTIM_EOA), false);
    });
  });

  describe('assessDelegatedCall', () => {
    test('CRITICAL when caller is denylisted', () => {
      const result = assessDelegatedCall({
        caller: ATTACKER,
        eoa: VICTIM_EOA,
        delegate: UNIVERSAL_ROUTER,
        tokenOutflow: false,
        callerPreviouslyInteracted: false,
      });
      assert.strictEqual(result.level, 'critical');
      assert.ok(result.reason.includes('known drainer'));
    });
    test('CRITICAL when tokenOutflow && !callerPreviouslyInteracted (drain pattern)', () => {
      const result = assessDelegatedCall({
        caller: '0x2222222222222222222222222222222222222222',
        eoa: VICTIM_EOA,
        delegate: UNIVERSAL_ROUTER,
        tokenOutflow: true,
        callerPreviouslyInteracted: false,
        tokenOutflowUsd: 120.06,
      });
      assert.strictEqual(result.level, 'critical');
      assert.ok(result.reason.includes('first-time caller'));
      assert.ok(result.reason.includes('120.06'));
    });
    test('HIGH when tokenOutflow && callerPreviouslyInteracted', () => {
      const result = assessDelegatedCall({
        caller: '0x2222222222222222222222222222222222222222',
        eoa: VICTIM_EOA,
        delegate: UNIVERSAL_ROUTER,
        tokenOutflow: true,
        callerPreviouslyInteracted: true,
        tokenOutflowUsd: 50,
      });
      assert.strictEqual(result.level, 'high');
      assert.ok(result.reason.includes('previously seen caller'));
      assert.ok(result.reason.includes('50'));
    });
    test('LOW when no token outflow', () => {
      const result = assessDelegatedCall({
        caller: '0x2222222222222222222222222222222222222222',
        eoa: VICTIM_EOA,
        delegate: UNIVERSAL_ROUTER,
        tokenOutflow: false,
        callerPreviouslyInteracted: false,
      });
      assert.strictEqual(result.level, 'low');
      assert.ok(result.reason.includes('no token outflow'));
    });
  });
});

describe('eip7702Alert - watcher integration tests', () => {
  let savedAlerts: Eip7702Alert[] = [];

  beforeEach(async () => {
    savedAlerts = [];
  });

  afterEach(async () => {
    // Clear alerts file
    const { promises: fs } = await import('node:fs');
    const path = (await import('node:path')).default;
    const { fileURLToPath } = await import('node:url');
    const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
    const ALERTS_FILE = path.join(DATA_DIR, 'eip7702-alerts.json');
    try {
      await fs.writeFile(ALERTS_FILE, '[]', 'utf8');
    } catch {}
  });

  test('watcher emits critical mass-delegation alert when threshold reached', async () => {
    const authStartBlock = 1000n;
    const blocks = new Map<bigint, any>();

    // Create 3 blocks each with an EIP-7702 tx from different EOA to same delegate
    for (let i = 0; i < 3; i++) {
      const eoa = `0x${(i + 1).toString(16).padStart(40, '0')}`;
      blocks.set(authStartBlock + BigInt(i), {
        number: authStartBlock + BigInt(i),
        transactions: [
          {
            hash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
            type: 'eip7702',
            from: eoa,
            authorizationList: [
              { authority: eoa, address: UNIVERSAL_ROUTER },
            ],
          },
        ],
      });
    }

    let tickCount = 0;
    const client = createMockClient({
      getBlockNumber: async () => {
        // First tick: returns 999 (initialization, lastProcessedBlock = 999)
        // Second tick: returns 1002 (processes blocks 1000, 1001, 1002)
        tickCount++;
        return tickCount === 1 ? 999n : authStartBlock + 2n;
      },
      getBlock: async ({ blockNumber: bn }) => blocks.get(bn) ?? { number: bn, transactions: [] },
    });

    const watcher = createDelegationWatcher({
      client,
      pollIntervalMs: 10,
      windowBlocks: 100,
      massThreshold: 3,
      onAlert: (alert) => savedAlerts.push(alert),
    });

    watcher.start();
      // Wait until the alert has actually landed instead of a fixed
      // sleep: alert emission is fire-and-forget plus a disk write,
      // so a fixed window is load-sensitive.
    const deadline = Date.now() + 5000;
    while (
      savedAlerts.filter((a) => a.kind === 'mass-delegation').length < 1 &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();

    const massAlerts = savedAlerts.filter((a) => a.kind === 'mass-delegation');
    assert.strictEqual(massAlerts.length, 1);
    assert.strictEqual(massAlerts[0].level, 'critical');
    assert.ok(massAlerts[0].reason.includes('mass-delegation'));
  });

  test('watcher keeps running when saving an alert fails', async () => {
    // Block the alerts file by turning it into a directory, so the
    // JSON write inside saveEip7702Alert fails. emitAlert must log
    // the failure and still deliver the alert to onAlert, not crash
    // the watcher (and the process) with an unhandled rejection.
    const { promises: fs } = await import('node:fs');
    const path = (await import('node:path')).default;
    const { fileURLToPath } = await import('node:url');
    const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
    const ALERTS_FILE = path.join(DATA_DIR, 'eip7702-alerts.json');
    try {
      await fs.unlink(ALERTS_FILE);
    } catch {}
    await fs.mkdir(ALERTS_FILE, { recursive: true });
    try {
      const authStartBlock = 1000n;
      const blocks = new Map<bigint, any>();
      for (let i = 0; i < 3; i++) {
        const eoa = `0x${(i + 1).toString(16).padStart(40, '0')}`;
        blocks.set(authStartBlock + BigInt(i), {
          number: authStartBlock + BigInt(i),
          transactions: [
            {
              hash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
              type: 'eip7702',
              from: eoa,
              authorizationList: [{ authority: eoa, address: UNIVERSAL_ROUTER }],
            },
          ],
        });
      }
      let tickCount = 0;
      const client = createMockClient({
        getBlockNumber: async () => {
          tickCount++;
          return tickCount === 1 ? 999n : authStartBlock + 2n;
        },
        getBlock: async ({ blockNumber: bn }) => blocks.get(bn) ?? { number: bn, transactions: [] },
      });
      const watcher = createDelegationWatcher({
        client,
        pollIntervalMs: 10,
        windowBlocks: 100,
        massThreshold: 3,
        onAlert: (alert) => savedAlerts.push(alert),
      });
      watcher.start();
      const deadline = Date.now() + 5000;
      while (
        savedAlerts.filter((a) => a.kind === 'mass-delegation').length < 1 &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      watcher.stop();
      const mass = savedAlerts.filter((a) => a.kind === 'mass-delegation');
      assert.strictEqual(mass.length, 1);
    } finally {
      await fs.rmdir(ALERTS_FILE);
      try {
        await fs.writeFile(ALERTS_FILE, '[]', 'utf8');
      } catch {}
    }
  });

  test('watcher does not alert for normal EOA (no delegation)', async () => {
    const client = createMockClient({
      getBlockNumber: async () => 1001n,
      getBlock: async () => ({
        number: 1000n,
        transactions: [
          {
            hash: '0x1234',
            type: 'legacy',
            authorizationList: undefined,
          },
        ],
      }),
    });

    const watcher = createDelegationWatcher({
      client,
      pollIntervalMs: 10,
      onAlert: (alert) => savedAlerts.push(alert),
    });

    watcher.start();
    await new Promise((r) => setTimeout(r, 50));
    watcher.stop();

    assert.strictEqual(savedAlerts.length, 0);
  });

  test('REAL-CASE FIXTURE: assessDelegatedCall returns CRITICAL for 30 Nov 2026 drain pattern', () => {
    // Real case facts (BNB Chain, 30 Nov 2026):
    // Victim EOA: 0xD1a8b5B354Efa117b55b26e9682988009E948128
    // Attacker: 0xfC3f03FF95FA11061EF57e4C2161EAE4425f9637
    // Victim delegated to Uniswap Universal Router (executor example; actual delegate not published)
    // Attacker called victim with swap calldata; USDT transferred out in same tx
    // Drained: 120.06 USDT (~Rp 2 juta)
    // Another victim (@fakehamster_) lost 5k same way via EIP-7702
    // NOTE: This module watches Ethereum mainnet; pattern is chain-agnostic.
    // The Universal Router address below is an EXECUTOR EXAMPLE, not the victim's actual delegate.

    const result = assessDelegatedCall({
      caller: ATTACKER,
      eoa: VICTIM_EOA,
      delegate: UNIVERSAL_ROUTER,
      tokenOutflow: true,
      callerPreviouslyInteracted: false,
      tokenOutflowUsd: 120.06,
    });

    assert.strictEqual(result.level, 'critical');
    assert.ok(result.reason.includes('known drainer') || result.reason.includes('first-time caller'));
  });

  test('REAL-CASE FIXTURE: watcher detects drain and saves CRITICAL delegated-eoa alert', async () => {
    // Mock block with attacker's tx calling victim EOA
    const authBlockNumber = 1000n;
    const attackBlockNumber = 1010n;
    const txHash = '0x' + 'aa'.repeat(32);
    const transferValue = 120060000n; // 120.06 USDT (6 decimals)

    // First, we need to register the victim as a tracked EOA via an authorization
    const authBlock = {
      number: authBlockNumber,
      transactions: [
        {
          hash: '0x' + 'bb'.repeat(32),
          type: 'eip7702',
          from: VICTIM_EOA, // The EOA that authorized the delegation
          authorizationList: [
            { authority: VICTIM_EOA, address: UNIVERSAL_ROUTER },
          ],
        },
      ],
    };

    // Then the attack block with the drain tx
    const attackBlock = {
      number: attackBlockNumber,
      transactions: [
        {
          hash: txHash,
          type: 'eip7702',
          from: ATTACKER,
          to: VICTIM_EOA,
          authorizationList: [],
        },
      ],
    };

    // ERC-20 Transfer log from victim to attacker
    const transferLog = {
      address: USDT_ADDRESS,
      topics: [
        '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', // Transfer topic
        '0x' + VICTIM_EOA.slice(2).padStart(64, '0'), // from
        '0x' + ATTACKER.slice(2).padStart(64, '0'), // to
        '0x' + transferValue.toString(16).padStart(64, '0'), // value
      ],
      transactionHash: txHash,
      blockNumber: attackBlockNumber,
    };

    const mockTx = {
      hash: txHash,
      from: ATTACKER,
      to: VICTIM_EOA,
    };

    let tickCount = 0;
    const client = createMockClient({
      getBlockNumber: async () => {
        // First tick: returns 999 (initialization, lastProcessedBlock = 999)
        // Second tick: returns attackBlockNumber (processes blocks 1000 to 1010)
        tickCount++;
        return tickCount === 1 ? 999n : attackBlockNumber;
      },
      getBlock: async ({ blockNumber: bn }) => {
        if (bn === authBlockNumber) return authBlock;
        if (bn === attackBlockNumber) return attackBlock;
        return { number: bn, transactions: [] };
      },
      getLogs: async ({ fromBlock, toBlock }) => {
        // Only return transfer log when querying the attack block
        if (fromBlock === attackBlockNumber && toBlock === attackBlockNumber) {
          return [transferLog];
        }
        return [];
      },
      getTransaction: async ({ hash }) => (hash === txHash ? mockTx : null),
    });

    const watcher = createDelegationWatcher({
      client,
      pollIntervalMs: 10,
      windowBlocks: 100,
      onAlert: (alert) => savedAlerts.push(alert),
    });

    watcher.start();
    // Wait until the expected alert has actually landed
    // instead of a fixed sleep: alert emission is
    // fire-and-forget plus a disk write, so a fixed window
    // is load-sensitive. Matching by address, not a bare
    // count, so a late emission from the previous test
    // can never satisfy this wait early.
    const deadline = Date.now() + 5000;
    while (
      !savedAlerts.some((a) => a.kind === 'delegated-eoa' && a.eoa === VICTIM_EOA) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();

    const drainAlerts = savedAlerts.filter((a) => a.kind === 'delegated-eoa');
    assert.strictEqual(drainAlerts.length, 1);
    assert.strictEqual(drainAlerts[0].level, 'critical');
    assert.strictEqual(drainAlerts[0].eoa, VICTIM_EOA);
    assert.strictEqual(drainAlerts[0].delegate, UNIVERSAL_ROUTER);
    assert.strictEqual(drainAlerts[0].txHash, txHash);
    assert.ok(drainAlerts[0].reason.includes('known drainer') || drainAlerts[0].reason.includes('first-time caller'));
    assert.ok(drainAlerts[0].reason.includes(USDT_ADDRESS));
    assert.ok(drainAlerts[0].reason.includes(transferValue.toString()));
  });

  test('executor delegation => HIGH via assessDelegationLevel', () => {
    const result = assessDelegationLevel({
      delegate: UNIVERSAL_ROUTER,
      massCount: 1,
      firstSeenRecently: false,
      massThreshold: 3,
      delegateIsExecutor: true,
    });
    assert.strictEqual(result.level, 'high');
    assert.ok(result.reason.includes('generic executor'));
  });
});

describe('eip7702Alert - patterns P2/P4/P5/P7', () => {
  // Real-case fixtures (see eip7702-drain-cases.md). Addresses below are the
  // real ones from published reports; synthetic EOAs are marked as such.
  const BINANCE_14 = '0x28C6c06298d514Db089934071355E5743bf21d60';
  const BINANCE_SWEEPER = '0x63e842B054Bd624a465454D533C33F573e9c6fAe';
  const BINANCE_OPERATOR = '0x7C8601d4645b93cea45F71e118A729332e6B5CA0';
  const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

  let savedAlerts: Eip7702Alert[] = [];

  beforeEach(async () => {
    savedAlerts = [];
  });

  afterEach(async () => {
    const { promises: fs } = await import('node:fs');
    const path = (await import('node:path')).default;
    const { fileURLToPath } = await import('node:url');
    const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
    const ALERTS_FILE = path.join(DATA_DIR, 'eip7702-alerts.json');
    try {
      await fs.writeFile(ALERTS_FILE, '[]', 'utf8');
    } catch {}
  });

  function twoTickClient(blocks: Map<bigint, any>, overrides: any = {}) {
    let tickCount = 0;
    const head = Math.max(...[...blocks.keys()].map((b) => Number(b)));
    return createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        return tickCount === 1 ? BigInt(head - 1) : BigInt(head);
      },
      getBlock: async ({ blockNumber: bn }: any) => blocks.get(bn) ?? { number: bn, transactions: [] },
      ...overrides,
    });
  }

  function runWatcher(client: any) {
    const watcher = createDelegationWatcher({
      client,
      pollIntervalMs: 10,
      windowBlocks: 100,
      onAlert: (alert: Eip7702Alert) => savedAlerts.push(alert),
    });
    watcher.start();
    return watcher;
  }

  describe('P5 mass authorization (Binance, 29 Oct 2026)', () => {
    test('assessMassAuthorization: 50 auths to a new delegate => CRITICAL', () => {
      const result = assessMassAuthorization({ authCount: 50, delegateIsNew: true });
      assert.strictEqual(result.level, 'critical');
      assert.ok(result.reason.includes('50'));
    });
    test('assessMassAuthorization: 2 auths => LOW', () => {
      const result = assessMassAuthorization({ authCount: 2, delegateIsNew: true });
      assert.strictEqual(result.level, 'low');
    });
    test('assessMassAuthorization: 50 auths to a known delegate => HIGH', () => {
      const result = assessMassAuthorization({ authCount: 50, delegateIsNew: false });
      assert.strictEqual(result.level, 'high');
    });
    test('Binance operator is denylisted; Binance sweeper is a known sweeper', () => {
      assert.ok(DENYLISTED_CALLERS.includes(BINANCE_OPERATOR));
      assert.strictEqual(isDenylistedCaller(BINANCE_OPERATOR), true);
      assert.ok(KNOWN_SWEEPERS.includes(BINANCE_SWEEPER));
      assert.strictEqual(isKnownSweeper(BINANCE_SWEEPER), true);
      assert.strictEqual(isKnownSweeper('0x1111111111111111111111111111111111111111'), false);
    });

    test('watcher: one tx with 50 authorizations for Binance 14 => CRITICAL mass-authorization', async () => {
      // Real case: 29 Oct 2026 20:20:59 UTC, one tx carried 50 EIP-7702
      // authorizations for Binance 14 (nonces 18914775-18914824), all to the
      // sweeper 0x63e842B054Bd624a465454D533C33F573e9c6fAe. ~$2.5B left in one call.
      const txHash = '0x' + 'cc'.repeat(32);
      const auths = Array.from({ length: 50 }, () => ({
        authority: BINANCE_14,
        address: BINANCE_SWEEPER,
      }));
      const blocks = new Map<bigint, any>([
        [2000n, { number: 2000n, transactions: [{ hash: txHash, type: 'eip7702', from: BINANCE_OPERATOR, authorizationList: auths }] }],
      ]);
      const watcher = runWatcher(twoTickClient(blocks));
      // Wait until the expected alert has actually landed
      // instead of a fixed sleep: alert emission is
      // fire-and-forget plus a disk write, so a fixed window
      // is load-sensitive. Matching by address, not a bare
      // count, so a late emission from the previous test
      // can never satisfy this wait early.
      const deadline = Date.now() + 5000;
      while (
        !savedAlerts.some((a) => a.kind === 'mass-authorization' && a.eoa === BINANCE_14) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      watcher.stop();

      const massAuth = savedAlerts.filter((a) => a.kind === 'mass-authorization');
      assert.strictEqual(massAuth.length, 1);
      assert.strictEqual(massAuth[0].level, 'critical');
      assert.strictEqual(massAuth[0].eoa, BINANCE_14);
      assert.strictEqual(massAuth[0].delegate, BINANCE_SWEEPER);
      assert.strictEqual(massAuth[0].txHash, txHash);
    });
  });

  describe('P7 future-deposit trapping (CrimeEnjoyor cohort)', () => {
    test('assessDelegationLevel: known sweeper delegate => HIGH', () => {
      const result = assessDelegationLevel({
        delegate: BINANCE_SWEEPER,
        massCount: 1,
        firstSeenRecently: true,
        delegateIsKnownSweeper: true,
      });
      assert.strictEqual(result.level, 'high');
      assert.ok(result.reason.includes('sweeper'));
    });

    test('watcher: delegation to a known sweeper on a zero-balance EOA => HIGH at detection time', async () => {
      // P7: the trap is set when the delegation lands, even with no funds.
      // CrimeEnjoyor registered ~79,000 delegations to EOAs with almost no
      // balance and swept future deposits. Synthetic zero-balance EOA here.
      const zeroEoa = '0x00000000000000000000000000000000000000A7';
      const txHash = '0x' + 'dd'.repeat(32);
      const blocks = new Map<bigint, any>([
        [2000n, { number: 2000n, transactions: [{ hash: txHash, type: 'eip7702', from: zeroEoa, authorizationList: [{ authority: zeroEoa, address: BINANCE_SWEEPER }] }] }],
      ]);
      const watcher = runWatcher(twoTickClient(blocks, { getBalance: async () => 0n }));
      await new Promise((r) => setTimeout(r, 150));
      watcher.stop();

      const delegation = savedAlerts.filter((a) => a.kind === 'delegation' && a.eoa === zeroEoa);
      assert.strictEqual(delegation.length, 1);
      assert.strictEqual(delegation[0].level, 'high');
      assert.ok(delegation[0].reason.includes('sweeper'));
      assert.ok(delegation[0].reason.includes('Zero balance'));
      assert.ok(delegation[0].reason.includes('future-deposit'));
    });
  });

  describe('P2 batch-transaction phishing (Inferno, May-Aug 2025)', () => {
    test('assessBatchPhishing: new delegate + outflow in the same tx => CRITICAL', () => {
      const result = assessBatchPhishing({ delegateIsNew: true, tokenOutflow: true });
      assert.strictEqual(result.level, 'critical');
    });
    test('assessBatchPhishing: known delegate + outflow => LOW', () => {
      const result = assessBatchPhishing({ delegateIsNew: false, tokenOutflow: true });
      assert.strictEqual(result.level, 'low');
    });
    test('assessBatchPhishing: new delegate, no outflow => LOW', () => {
      const result = assessBatchPhishing({ delegateIsNew: true, tokenOutflow: false });
      assert.strictEqual(result.level, 'low');
    });

    test('watcher: authorization to a new delegate with a token outflow in the same tx => CRITICAL batch-phishing', async () => {
      // Fixture stands in for the Inferno Drainer case C2 (24 May 2025,
      // $146,551): the victim signed a batch that looked like a normal
      // transaction, authorized a fresh delegate, and tokens left in the
      // same transaction. The real victim address was not published, so a
      // synthetic EOA is used here.
      const victim = '0x00000000000000000000000000000000000000C2';
      const freshDelegate = '0x2222222222222222222222222222222222222222';
      const txHash = '0x' + 'ee'.repeat(32);
      const receipt = {
        logs: [
          {
            address: USDT_ADDRESS,
            topics: [
              TRANSFER_TOPIC,
              '0x' + victim.slice(2).padStart(64, '0'),
              '0x' + '9999999999999999999999999999999999999999',
              '0x' + (146551000000n).toString(16).padStart(64, '0'),
            ],
            transactionHash: txHash,
          },
        ],
      };
      const blocks = new Map<bigint, any>([
        [2000n, { number: 2000n, transactions: [{ hash: txHash, type: 'eip7702', from: victim, authorizationList: [{ authority: victim, address: freshDelegate }] }] }],
      ]);
      const watcher = runWatcher(twoTickClient(blocks, { getTransactionReceipt: async () => receipt }));
      await new Promise((r) => setTimeout(r, 150));
      watcher.stop();

      const phish = savedAlerts.filter((a) => a.kind === 'batch-phishing');
      assert.strictEqual(phish.length, 1);
      assert.strictEqual(phish[0].level, 'critical');
      assert.strictEqual(phish[0].eoa, getAddress(victim));
      assert.strictEqual(phish[0].delegate, getAddress(freshDelegate));
    });
  });

  describe('P4 delegated admin + unguarded executor (QNT, 28 Apr 2026)', () => {
    test('hasGenericExecuteSelector detects the execute(address,uint256,bytes) selector', () => {
      assert.strictEqual(hasGenericExecuteSelector('0x6080604052b61d27f60080fd5b50'), true);
      assert.strictEqual(hasGenericExecuteSelector('0xB61D27F6'), true);
      assert.strictEqual(hasGenericExecuteSelector('0x6001600055'), false);
      assert.strictEqual(hasGenericExecuteSelector(null), false);
    });
    test('assessExecutorExposure: generic execute present => HIGH; executed as admin => CRITICAL', () => {
      assert.strictEqual(assessExecutorExposure({ hasGenericExecute: true, executedAsAdmin: false }).level, 'high');
      assert.strictEqual(assessExecutorExposure({ hasGenericExecute: true, executedAsAdmin: true }).level, 'critical');
      assert.strictEqual(assessExecutorExposure({ hasGenericExecute: false, executedAsAdmin: false }).level, 'low');
    });

    test('watcher: new delegate whose bytecode carries a generic execute selector => HIGH executor-exposure', async () => {
      // Fixture stands in for the QNT reserve pool case C7 (28 Apr 2026,
      // 1,974.5 QNT): the admin EOA was delegated to a BatchExecutor with a
      // public batch() and no access check. The real BatchExecutor address
      // was not published, so a synthetic delegate carrying the generic
      // execute shape is used here.
      const adminEoa = '0x00000000000000000000000000000000000000A4';
      const batchExecutor = '0x3333333333333333333333333333333333333333';
      const txHash = '0x' + 'ff'.repeat(32);
      const blocks = new Map<bigint, any>([
        [2000n, { number: 2000n, transactions: [{ hash: txHash, type: 'eip7702', from: adminEoa, authorizationList: [{ authority: adminEoa, address: batchExecutor }] }] }],
      ]);
      const watcher = runWatcher(
        twoTickClient(blocks, { getBytecode: async () => '0x608060405234801561001057600080fd5b50b61d27f6abcdef' })
      );
      await new Promise((r) => setTimeout(r, 150));
      watcher.stop();

      const exposure = savedAlerts.filter((a) => a.kind === 'executor-exposure');
      assert.strictEqual(exposure.length, 1);
      assert.strictEqual(exposure[0].level, 'high');
      assert.strictEqual(exposure[0].delegate, getAddress(batchExecutor));
      assert.ok(exposure[0].reason.includes('QNT'));
    });
  });

  describe('P3 caller-pair timing (first contact is not prior contact)', () => {
    test('watcher: non-denylisted first-time caller draining a tracked EOA => CRITICAL, not HIGH', async () => {
      // Regression test: caller pairs must only count interactions from
      // EARLIER blocks. A caller first seen in the same block as the
      // outflow is a first-time caller, so the drain is CRITICAL.
      const caller = '0x4444444444444444444444444444444444444444';
      const authBlockNumber = 1990n;
      const attackBlockNumber = 2000n;
      const txHash = '0x' + 'ab'.repeat(32);
      const transferValue = 50000000n;
      const authBlock = {
        number: authBlockNumber,
        transactions: [
          { hash: '0x' + 'ba'.repeat(32), type: 'eip7702', from: VICTIM_EOA, authorizationList: [{ authority: VICTIM_EOA, address: UNIVERSAL_ROUTER }] },
        ],
      };
      const attackBlock = {
        number: attackBlockNumber,
        transactions: [{ hash: txHash, type: 'eip7702', from: caller, to: VICTIM_EOA, authorizationList: [] }],
      };
      const transferLog = {
        address: USDT_ADDRESS,
        topics: [
          TRANSFER_TOPIC,
          '0x' + VICTIM_EOA.slice(2).padStart(64, '0'),
          '0x' + caller.slice(2).padStart(64, '0'),
          '0x' + transferValue.toString(16).padStart(64, '0'),
        ],
        transactionHash: txHash,
        blockNumber: attackBlockNumber,
      };
      const blocks = new Map<bigint, any>([
        [authBlockNumber, authBlock],
        [attackBlockNumber, attackBlock],
      ]);
      let tickCount = 0;
      const client = createMockClient({
        getBlockNumber: async () => {
          tickCount++;
          if (tickCount === 1) return 1989n;
          if (tickCount === 2) return 1990n;
          return 2000n;
        },
        getBlock: async ({ blockNumber: bn }: any) => blocks.get(bn) ?? { number: bn, transactions: [] },
        getLogs: async ({ fromBlock, toBlock }: any) => {
          // Only return the transfer log when querying the attack block.
          if (fromBlock === attackBlockNumber && toBlock === attackBlockNumber) {
            return [transferLog];
          }
          return [];
        },
        getTransaction: async ({ hash }: any) => (hash === txHash ? { hash: txHash, from: caller, to: VICTIM_EOA } : null),
      });
      const watcher = runWatcher(client);
      await new Promise((r) => setTimeout(r, 250));
      watcher.stop();

      const drain = savedAlerts.filter((a) => a.kind === 'delegated-eoa');
      assert.strictEqual(drain.length, 1);
      assert.strictEqual(drain[0].level, 'critical');
      assert.ok(drain[0].reason.includes('first-time caller'));
    });
  });
});

describe('eip7702Alert - authority recovery (live viem shape)', () => {
  // Real mainnet authorization tuple (block 26533901, tx
  // 0x8ccd60da02593832834d0f09b8dc0a71a18c19b11b9d0a08b9f036a115508754).
  // Live viem entries carry NO `authority` field, only address, chainId,
  // nonce, r, s, yParity. The authority below was recovered with
  // viem recoverAuthorizationAddress; it differs from the tx sender,
  // so the recovery step matters.
  const REAL_AUTH = {
    address: '0xb94b392b61c16ddb7118849d4970570c07f75dd1',
    chainId: 1,
    nonce: 7,
    r: '0x4c18fd3476359dd9acff8f1f6a356220b82da4439384041b241f2a6b8d70c9de',
    s: '0x2232e7119e99e634c6770df2f7246469395597647c9b6fc9b5e28589d643230f',
    yParity: 0,
  };
  const REAL_AUTHORITY = '0x8C16C6Fead6693776C20aFCb942EC35aF2461bf8';

  let savedAlerts: Eip7702Alert[] = [];

  beforeEach(async () => {
    savedAlerts = [];
  });

  afterEach(async () => {
    const { promises: fs } = await import('node:fs');
    const path = (await import('node:path')).default;
    const { fileURLToPath } = await import('node:url');
    const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
    const ALERTS_FILE = path.join(DATA_DIR, 'eip7702-alerts.json');
    try {
      await fs.writeFile(ALERTS_FILE, '[]', 'utf8');
    } catch {}
  });

  test('watcher recovers the EOA from the authorization signature when authority is absent', async () => {
    const txHash = '0x' + '12'.repeat(32);
    const blocks = new Map<bigint, any>([
      [2000n, { number: 2000n, transactions: [{ hash: txHash, type: 'eip7702', from: '0x05917c2b4811e78deaa4f68f3900242acfb9beab', authorizationList: [REAL_AUTH] }] }],
    ]);
    let tickCount = 0;
    const client = createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        return tickCount === 1 ? 1999n : 2000n;
      },
      getBlock: async ({ blockNumber: bn }: any) => blocks.get(bn) ?? { number: bn, transactions: [] },
    });
    const watcher = createDelegationWatcher({
      client,
      pollIntervalMs: 10,
      onAlert: (alert: Eip7702Alert) => savedAlerts.push(alert),
    });
    watcher.start();
    // Wait until the expected alert has actually landed
    // instead of a fixed sleep: alert emission is
    // fire-and-forget plus a disk write, so a fixed window
    // is load-sensitive. Matching by address, not a bare
    // count, so a late emission from the previous test
    // can never satisfy this wait early.
    const deadline = Date.now() + 5000;
    while (
      !savedAlerts.some((a) => a.kind === 'delegation' && a.eoa === REAL_AUTHORITY) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();

    const delegation = savedAlerts.filter((a) => a.kind === 'delegation');
    assert.strictEqual(delegation.length, 1);
    assert.strictEqual(delegation[0].eoa, REAL_AUTHORITY);
    assert.strictEqual(delegation[0].delegate, getAddress(REAL_AUTH.address));
  });

  test('watcher skips a malformed authorization entry without killing the block', async () => {
    const txHash = '0x' + '34'.repeat(32);
    const blocks = new Map<bigint, any>([
      [2000n, { number: 2000n, transactions: [{ hash: txHash, type: 'eip7702', from: '0x05917c2b4811e78deaa4f68f3900242acfb9beab', authorizationList: [{ address: 'not-an-address', authority: 'also-bad' }, REAL_AUTH] }] }],
    ]);
    let tickCount = 0;
    const client = createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        return tickCount === 1 ? 1999n : 2000n;
      },
      getBlock: async ({ blockNumber: bn }: any) => blocks.get(bn) ?? { number: bn, transactions: [] },
    });
    const watcher = createDelegationWatcher({
      client,
      pollIntervalMs: 10,
      onAlert: (alert: Eip7702Alert) => savedAlerts.push(alert),
    });
    watcher.start();
    // Wait until the expected alert has actually landed
    // instead of a fixed sleep: alert emission is
    // fire-and-forget plus a disk write, so a fixed window
    // is load-sensitive. Matching by address, not a bare
    // count, so a late emission from the previous test
    // can never satisfy this wait early.
    const deadline = Date.now() + 5000;
    while (
      !savedAlerts.some((a) => a.kind === 'delegation' && a.eoa === REAL_AUTHORITY) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();

    const delegation = savedAlerts.filter((a) => a.kind === 'delegation');
    assert.strictEqual(delegation.length, 1);
    assert.strictEqual(delegation[0].eoa, REAL_AUTHORITY);
  });
});

describe('eip7702Alert - drain log shapes', () => {
  const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const CALLER = '0x5555555555555555555555555555555555555555';

  let savedAlerts: Eip7702Alert[] = [];

  beforeEach(async () => {
    savedAlerts = [];
  });

  afterEach(async () => {
    const { promises: fs } = await import('node:fs');
    const path = (await import('node:path')).default;
    const { fileURLToPath } = await import('node:url');
    const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
    const ALERTS_FILE = path.join(DATA_DIR, 'eip7702-alerts.json');
    try {
      await fs.writeFile(ALERTS_FILE, '[]', 'utf8');
    } catch {}
  });

  function drainClient(transferLog: any) {
    const authBlockNumber = 1990n;
    const attackBlockNumber = 2000n;
    const txHash = '0x' + '5a'.repeat(32);
    const blocks = new Map<bigint, any>([
      [authBlockNumber, { number: authBlockNumber, transactions: [{ hash: '0x' + '5b'.repeat(32), type: 'eip7702', from: VICTIM_EOA, authorizationList: [{ authority: VICTIM_EOA, address: UNIVERSAL_ROUTER }] }] }],
      [attackBlockNumber, { number: attackBlockNumber, transactions: [{ hash: txHash, type: 'eip7702', from: CALLER, to: VICTIM_EOA, authorizationList: [] }] }],
    ]);
    let tickCount = 0;
    return createMockClient({
      getBlockNumber: async () => {
        tickCount++;
        if (tickCount === 1) return 1989n;
        if (tickCount === 2) return 1990n;
        return 2000n;
      },
      getBlock: async ({ blockNumber: bn }: any) => blocks.get(bn) ?? { number: bn, transactions: [] },
      getLogs: async ({ fromBlock, toBlock }: any) => {
        if (fromBlock === attackBlockNumber && toBlock === attackBlockNumber) {
          return [transferLog];
        }
        return [];
      },
      getTransaction: async ({ hash }: any) => (hash === txHash ? { hash: txHash, from: CALLER, to: VICTIM_EOA } : null),
    });
  }

  async function runDrainWatcher(client: any) {
    const watcher = createDelegationWatcher({
      client,
      pollIntervalMs: 10,
      onAlert: (alert: Eip7702Alert) => savedAlerts.push(alert),
    });
    watcher.start();
    // Wait until the expected alert has actually landed
    // instead of a fixed sleep: alert emission is
    // fire-and-forget plus a disk write, so a fixed window
    // is load-sensitive. Matching by address, not a bare
    // count, so a late emission from the previous test
    // can never satisfy this wait early.
    const deadline = Date.now() + 5000;
    while (
      !savedAlerts.some((a) => a.kind === 'delegated-eoa' && a.eoa === VICTIM_EOA) &&
      Date.now() < deadline
    ) {
      await new Promise((r) => setTimeout(r, 25));
    }
    watcher.stop();
  }

  test('standard ERC-20 Transfer (value in data, no topics[3]) is detected as a drain', async () => {
    // A real ERC-20 Transfer has only from/to indexed; the amount is data.
    const transferValue = 120060000n; // 120.06 USDT (6 decimals)
    const log = {
      address: USDT_ADDRESS,
      topics: [
        TRANSFER_TOPIC,
        '0x' + VICTIM_EOA.slice(2).padStart(64, '0'),
        '0x' + CALLER.slice(2).padStart(64, '0'),
      ],
      data: '0x' + transferValue.toString(16).padStart(64, '0'),
      transactionHash: '0x' + '5a'.repeat(32),
      blockNumber: 2000n,
    };
    await runDrainWatcher(drainClient(log));

    const drain = savedAlerts.filter((a) => a.kind === 'delegated-eoa');
    assert.strictEqual(drain.length, 1);
    assert.strictEqual(drain[0].level, 'critical');
    assert.ok(drain[0].reason.includes('first-time caller'));
    assert.ok(drain[0].reason.includes(USDT_ADDRESS));
    assert.ok(drain[0].reason.includes(transferValue.toString()));
  });

  test('a log emitted by the EOA itself is not a token outflow', async () => {
    // Delegated code runs in the EOA context, so its own logs carry
    // address == eoa. Such a log must not count as tokens leaving.
    const log = {
      address: VICTIM_EOA,
      topics: [
        TRANSFER_TOPIC,
        '0x' + VICTIM_EOA.slice(2).padStart(64, '0'),
        '0x' + CALLER.slice(2).padStart(64, '0'),
        '0x' + (917551056842671309452305380979543736893630245704n).toString(16).padStart(64, '0'),
      ],
      data: '0x',
      transactionHash: '0x' + '5a'.repeat(32),
      blockNumber: 2000n,
    };
    await runDrainWatcher(drainClient(log));

    const drain = savedAlerts.filter((a) => a.kind === 'delegated-eoa');
    assert.strictEqual(drain.length, 0);
  });
});

describe('eip7702Alert - lane A fixes (sliding window, data-first amount, chainId 0, allowlist)', () => {
  const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const CALLER = '0x5555555555555555555555555555555555555555';
  const FRESH_DELEGATE = '0x2222222222222222222222222222222222222222';

  let savedAlerts: Eip7702Alert[] = [];

  beforeEach(async () => {
    savedAlerts = [];
  });

  afterEach(async () => {
    const { promises: fs } = await import('node:fs');
    const path = (await import('node:path')).default;
    const { fileURLToPath } = await import('node:url');
    const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
    const ALERTS_FILE = path.join(DATA_DIR, 'eip7702-alerts.json');
    try {
      await fs.writeFile(ALERTS_FILE, '[]', 'utf8');
    } catch {}
  });

  // Each tick returns the next head from `heads`; once exhausted it keeps
  // returning the last head. heads[0] only initializes lastProcessedBlock.
  function seqClient(blocks: Map<bigint, any>, heads: bigint[], overrides: any = {}) {
    let tickCount = 0;
    return createMockClient({
      getBlockNumber: async () => heads[Math.min(tickCount++, heads.length - 1)],
      getBlock: async ({ blockNumber: bn }: any) => blocks.get(bn) ?? { number: bn, transactions: [] },
      ...overrides,
    });
  }

  function runWatcher(client: any, windowBlocks = 100, massThreshold = 3) {
    const watcher = createDelegationWatcher({
      client,
      pollIntervalMs: 10,
      windowBlocks,
      massThreshold,
      onAlert: (alert: Eip7702Alert) => savedAlerts.push(alert),
    });
    watcher.start();
    return watcher;
  }

  function authTx(hashByte: string, eoa: string, delegate: string, chainId?: number) {
    return {
      hash: '0x' + hashByte.repeat(32),
      type: 'eip7702',
      from: eoa,
      authorizationList: [{ authority: eoa, address: delegate, ...(chainId !== undefined ? { chainId } : {}) }],
    };
  }

  describe('P1 sliding window', () => {
    test('3 EOAs in one window trigger mass, then the count drops below threshold after the window slides', async () => {
      const eoaA = '0x00000000000000000000000000000000000000A1';
      const eoaB = '0x00000000000000000000000000000000000000A2';
      const eoaC = '0x00000000000000000000000000000000000000A3';
      const eoaE = '0x00000000000000000000000000000000000000A5';
      const blocks = new Map<bigint, any>([
        [1000n, { number: 1000n, transactions: [authTx('a1', eoaA, FRESH_DELEGATE)] }],
        [1001n, { number: 1001n, transactions: [authTx('a2', eoaB, FRESH_DELEGATE)] }],
        [1002n, { number: 1002n, transactions: [authTx('a3', eoaC, FRESH_DELEGATE)] }],
        [1200n, { number: 1200n, transactions: [authTx('a5', eoaE, FRESH_DELEGATE)] }],
      ]);
      const watcher = runWatcher(seqClient(blocks, [999n, 1002n, 1200n]));
      // Wait until the expected alert has actually landed
      // instead of a fixed sleep: alert emission is
      // fire-and-forget plus a disk write, so a fixed window
      // is load-sensitive. Matching by address, not a bare
      // count, so a late emission from the previous test
      // can never satisfy this wait early.
      const deadline = Date.now() + 5000;
      while (
        !savedAlerts.some((a) => a.kind === 'delegation' && a.eoa === getAddress(eoaE)) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      watcher.stop();

      const mass = savedAlerts.filter((a) => a.kind === 'mass-delegation');
      assert.strictEqual(mass.length, 1);
      assert.strictEqual(mass[0].level, 'critical');
      // After the window slid past blocks 1000-1002, only the block 1200
      // EOA is still counted, so no second mass alert fired.
      const stats = watcher.getDelegateStats(FRESH_DELEGATE);
      assert.ok(stats);
      assert.strictEqual(stats.eoaCount, 1);
    });
  });

  describe('firstSeenRecently semantics', () => {
    test('a delegate first seen 150 blocks ago is no longer HIGH for being new', async () => {
      const eoaA = '0x00000000000000000000000000000000000000B1';
      const eoaB = '0x00000000000000000000000000000000000000B2';
      const eoaC = '0x00000000000000000000000000000000000000B3';
      const blocks = new Map<bigint, any>([
        [1000n, { number: 1000n, transactions: [authTx('b1', eoaA, FRESH_DELEGATE)] }],
        [1090n, { number: 1090n, transactions: [authTx('b2', eoaB, FRESH_DELEGATE)] }],
        [1150n, { number: 1150n, transactions: [authTx('b3', eoaC, FRESH_DELEGATE)] }],
      ]);
      const watcher = runWatcher(seqClient(blocks, [999n, 1000n, 1090n, 1150n]));
      // Wait until the expected alert has actually landed
      // instead of a fixed sleep: alert emission is
      // fire-and-forget plus a disk write, so a fixed window
      // is load-sensitive. Matching by address, not a bare
      // count, so a late emission from the previous test
      // can never satisfy this wait early.
      const deadline = Date.now() + 5000;
      while (
        !savedAlerts.some((a) => a.kind === 'delegation' && a.eoa === getAddress(eoaC)) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      watcher.stop();

      const delegation = savedAlerts.filter((a) => a.kind === 'delegation');
      const forB = delegation.find((a) => a.eoa === getAddress(eoaB));
      const forC = delegation.find((a) => a.eoa === getAddress(eoaC));
      assert.ok(forB);
      assert.strictEqual(forB.level, 'high');
      // At block 1150 the delegate was first seen 150 blocks ago, outside
      // the 100-block window, so "first seen recently" no longer applies.
      assert.ok(forC);
      assert.strictEqual(forC.level, 'medium');
      assert.ok(!forC.reason.includes('first seen'));
    });
  });

  describe('P2 amount from data', () => {
    function p2Client(receiptLogs: any[]) {
      const victim = '0x00000000000000000000000000000000000000C2';
      const txHash = '0x' + 'ee'.repeat(32);
      const receipt = { logs: receiptLogs };
      const blocks = new Map<bigint, any>([
        [2000n, { number: 2000n, transactions: [authTx('ee', victim, FRESH_DELEGATE)] }],
      ]);
      return seqClient(blocks, [1999n, 2000n], { getTransactionReceipt: async () => receipt });
    }

    test('standard Transfer (amount in data, topics 0-2 only) with amount > 0 is CRITICAL', async () => {
      const victim = '0x00000000000000000000000000000000000000C2';
      const amount = 146551000000n;
      const log = {
        address: USDT_ADDRESS,
        topics: [
          TRANSFER_TOPIC,
          '0x' + victim.slice(2).padStart(64, '0'),
          '0x' + '9999999999999999999999999999999999999999',
        ],
        data: '0x' + amount.toString(16).padStart(64, '0'),
        transactionHash: '0x' + 'ee'.repeat(32),
      };
      const watcher = runWatcher(p2Client([log]));
      // Wait until the expected alert has actually landed
      // instead of a fixed sleep: alert emission is
      // fire-and-forget plus a disk write, so a fixed window
      // is load-sensitive. Matching by address, not a bare
      // count, so a late emission from the previous test
      // can never satisfy this wait early.
      const deadline = Date.now() + 5000;
      while (
        !savedAlerts.some((a) => a.kind === 'batch-phishing' && a.eoa === getAddress(victim)) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      watcher.stop();

      const phish = savedAlerts.filter((a) => a.kind === 'batch-phishing');
      assert.strictEqual(phish.length, 1);
      assert.strictEqual(phish[0].level, 'critical');
      assert.strictEqual(phish[0].eoa, getAddress(victim));
    });

    test('standard Transfer with amount 0 is NOT CRITICAL', async () => {
      const victim = '0x00000000000000000000000000000000000000C2';
      const log = {
        address: USDT_ADDRESS,
        topics: [
          TRANSFER_TOPIC,
          '0x' + victim.slice(2).padStart(64, '0'),
          '0x' + '9999999999999999999999999999999999999999',
        ],
        data: '0x' + (0n).toString(16).padStart(64, '0'),
        transactionHash: '0x' + 'ee'.repeat(32),
      };
      const watcher = runWatcher(p2Client([log]));
      await new Promise((r) => setTimeout(r, 200));
      watcher.stop();

      const phish = savedAlerts.filter((a) => a.kind === 'batch-phishing');
      assert.strictEqual(phish.length, 0);
    });
  });

  describe('drain amount source', () => {
    function drainClient(transferLog: any) {
      const authBlockNumber = 1990n;
      const attackBlockNumber = 2000n;
      const txHash = '0x' + '5a'.repeat(32);
      const blocks = new Map<bigint, any>([
        [authBlockNumber, { number: authBlockNumber, transactions: [authTx('5b', VICTIM_EOA, UNIVERSAL_ROUTER)] }],
        [attackBlockNumber, { number: attackBlockNumber, transactions: [{ hash: txHash, type: 'eip7702', from: CALLER, to: VICTIM_EOA, authorizationList: [] }] }],
      ]);
      return createMockClient({
        getBlockNumber: async () => {
          // ticks: init 1989, then 1990, then 2000
          drainClientTick++;
          if (drainClientTick === 1) return 1989n;
          if (drainClientTick === 2) return 1990n;
          return 2000n;
        },
        getBlock: async ({ blockNumber: bn }: any) => blocks.get(bn) ?? { number: bn, transactions: [] },
        getLogs: async ({ fromBlock, toBlock }: any) => {
          if (fromBlock === attackBlockNumber && toBlock === attackBlockNumber) {
            return [transferLog];
          }
          return [];
        },
        getTransaction: async ({ hash }: any) => (hash === txHash ? { hash: txHash, from: CALLER, to: VICTIM_EOA } : null),
      });
    }
    let drainClientTick = 0;

    async function runDrain(client: any) {
      drainClientTick = 0;
      const watcher = runWatcher(client);
      // Wait until the expected alert has actually landed
      // instead of a fixed sleep: alert emission is
      // fire-and-forget plus a disk write, so a fixed window
      // is load-sensitive. Matching by address, not a bare
      // count, so a late emission from the previous test
      // can never satisfy this wait early.
      const deadline = Date.now() + 5000;
      while (
        !savedAlerts.some((a) => a.kind === 'delegated-eoa' && a.eoa === VICTIM_EOA) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      watcher.stop();
    }

    function stdTransferLog(data: string, topics3?: string) {
      const topics: string[] = [
        TRANSFER_TOPIC,
        '0x' + VICTIM_EOA.slice(2).padStart(64, '0'),
        '0x' + CALLER.slice(2).padStart(64, '0'),
      ];
      if (topics3) topics.push(topics3);
      return {
        address: USDT_ADDRESS,
        topics,
        data,
        transactionHash: '0x' + '5a'.repeat(32),
        blockNumber: 2000n,
      };
    }

    test('data wins over topics[3] when both carry a value', async () => {
      const fromData = 120060000n;
      const fromTopic = 999n;
      const log = stdTransferLog(
        '0x' + fromData.toString(16).padStart(64, '0'),
        '0x' + fromTopic.toString(16).padStart(64, '0'),
      );
      await runDrain(drainClient(log));

      const drain = savedAlerts.filter((a) => a.kind === 'delegated-eoa');
      assert.strictEqual(drain.length, 1);
      assert.strictEqual(drain[0].level, 'critical');
      assert.ok(drain[0].reason.includes(fromData.toString()));
      assert.ok(!drain[0].reason.includes(`value: ${fromTopic.toString()}`));
    });

    test('topics[3] is used only when data is empty', async () => {
      const fromTopic = 50000000n;
      const log = stdTransferLog('0x', '0x' + fromTopic.toString(16).padStart(64, '0'));
      await runDrain(drainClient(log));

      const drain = savedAlerts.filter((a) => a.kind === 'delegated-eoa');
      assert.strictEqual(drain.length, 1);
      assert.strictEqual(drain[0].level, 'critical');
      assert.ok(drain[0].reason.includes(fromTopic.toString()));
    });
  });

  describe('chainId 0 (chain-agnostic authorization)', () => {
    test('assessDelegationLevel: chainId 0 raises medium to high', () => {
      const result = assessDelegationLevel({
        delegate: FRESH_DELEGATE,
        massCount: 1,
        firstSeenRecently: false,
        massThreshold: 3,
        chainAgnostic: true,
      });
      assert.strictEqual(result.level, 'high');
      assert.ok(result.reason.includes('chain-agnostic authorization (chainId=0, valid on every chain)'));
    });

    test('assessDelegationLevel: chainId 0 raises high to critical, critical stays critical', () => {
      const highToCritical = assessDelegationLevel({
        delegate: FRESH_DELEGATE,
        massCount: 1,
        firstSeenRecently: true,
        massThreshold: 3,
        chainAgnostic: true,
      });
      assert.strictEqual(highToCritical.level, 'critical');
      assert.ok(highToCritical.reason.includes('chain-agnostic authorization (chainId=0, valid on every chain)'));

      const staysCritical = assessDelegationLevel({
        delegate: FRESH_DELEGATE,
        massCount: 3,
        firstSeenRecently: false,
        massThreshold: 3,
        chainAgnostic: true,
      });
      assert.strictEqual(staysCritical.level, 'critical');
    });

    test('watcher: authorization with chainId 0 bumps the delegation alert one level', async () => {
      const eoaA = '0x00000000000000000000000000000000000000D1';
      const eoaB = '0x00000000000000000000000000000000000000D2';
      const blocks = new Map<bigint, any>([
        [1000n, { number: 1000n, transactions: [authTx('d1', eoaA, FRESH_DELEGATE, 1)] }],
        [1001n, { number: 1001n, transactions: [authTx('d2', eoaB, FRESH_DELEGATE, 0)] }],
      ]);
      const watcher = runWatcher(seqClient(blocks, [999n, 1000n, 1001n]));
      // Wait until the expected alert has actually landed
      // instead of a fixed sleep: alert emission is
      // fire-and-forget plus a disk write, so a fixed window
      // is load-sensitive. Matching by address, not a bare
      // count, so a late emission from the previous test
      // can never satisfy this wait early.
      const deadline = Date.now() + 5000;
      while (
        !savedAlerts.some((a) => a.kind === 'delegation' && a.eoa === getAddress(eoaB)) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      watcher.stop();

      const delegation = savedAlerts.filter((a) => a.kind === 'delegation');
      const forB = delegation.find((a) => a.eoa === getAddress(eoaB));
      assert.ok(forB);
      // Base level would be high (first seen 1 block ago); chainId 0
      // bumps it to critical.
      assert.strictEqual(forB.level, 'critical');
      assert.ok(forB.reason.includes('chain-agnostic authorization (chainId=0, valid on every chain)'));
    });
  });

  describe('KNOWN_GOOD_DELEGATES allowlist', () => {
    test('allowlist holds the five verified smart-account delegates', () => {
      assert.strictEqual(KNOWN_GOOD_DELEGATES.length, 5);
      assert.ok(KNOWN_GOOD_DELEGATES.includes('0x7702cb554e6bFb442cb743A7dF23154544a7176C'));
      assert.ok(KNOWN_GOOD_DELEGATES.includes('0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B'));
      assert.ok(KNOWN_GOOD_DELEGATES.includes('0x000000005c84F8Fd50b21CAC312528A64437030e'));
      assert.ok(KNOWN_GOOD_DELEGATES.includes('0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00'));
      assert.ok(KNOWN_GOOD_DELEGATES.includes('0xd6CEDDe84be40893d153Be9d467CD6aD37875b28'));
    });

    test('a Calibur or Kernel delegation is verified and capped at LOW', () => {
      // Before the allowlist was unified, Calibur and Kernel were only
      // in the policy module, so the watcher scored them HIGH while the
      // agent said ALLOW. Both must now agree.
      const kernel = '0xd6CEDDe84be40893d153Be9d467CD6aD37875b28';
      assert.strictEqual(isKnownGoodDelegate(kernel), true);
      const result = assessDelegationLevel({
        delegate: kernel,
        massCount: 1,
        firstSeenRecently: true,
        massThreshold: 3,
        delegateIsKnownGood: true,
      });
      assert.strictEqual(result.level, 'low');
    });

    test('isKnownGoodDelegate matches case-insensitively, rejects others', () => {
      for (const d of KNOWN_GOOD_DELEGATES) {
        assert.strictEqual(isKnownGoodDelegate(d), true);
        assert.strictEqual(isKnownGoodDelegate(d.toLowerCase()), true);
      }
      assert.strictEqual(isKnownGoodDelegate(FRESH_DELEGATE), false);
      assert.strictEqual(isKnownGoodDelegate(VICTIM_EOA), false);
    });

    test('assessDelegationLevel: allowlisted delegate never rises above LOW', () => {
      const delegate = KNOWN_GOOD_DELEGATES[0];
      const massAndNew = assessDelegationLevel({
        delegate,
        massCount: 5,
        firstSeenRecently: true,
        massThreshold: 3,
        delegateIsKnownGood: true,
      });
      assert.strictEqual(massAndNew.level, 'low');

      const withChainAgnostic = assessDelegationLevel({
        delegate,
        massCount: 1,
        firstSeenRecently: true,
        massThreshold: 3,
        chainAgnostic: true,
        delegateIsKnownGood: true,
      });
      assert.strictEqual(withChainAgnostic.level, 'low');
    });

    test('watcher: delegation to an allowlisted delegate stays LOW, even at mass scale', async () => {
      const proxy = KNOWN_GOOD_DELEGATES[0];
      const eoas = ['0x00000000000000000000000000000000000000E1', '0x00000000000000000000000000000000000000E2', '0x00000000000000000000000000000000000000E3'];
      const blocks = new Map<bigint, any>([
        [1000n, { number: 1000n, transactions: [authTx('e1', eoas[0], proxy)] }],
        [1001n, { number: 1001n, transactions: [authTx('e2', eoas[1], proxy)] }],
        [1002n, { number: 1002n, transactions: [authTx('e3', eoas[2], proxy)] }],
      ]);
      const watcher = runWatcher(seqClient(blocks, [999n, 1002n]));
      // Wait until all three blocks are processed instead of a fixed
      // sleep: signature recovery plus the facts lookup plus the disk
      // write per alert makes a fixed 300 ms window load-sensitive.
      // The mass alert is emitted after the third delegation, so
      // waiting for it also drains every in-flight emission.
      const deadline = Date.now() + 5000;
      while (
        (savedAlerts.filter((a) => a.kind === 'delegation').length < 3 ||
          savedAlerts.filter((a) => a.kind === 'mass-delegation').length < 1) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 25));
      }
      watcher.stop();

      const delegation = savedAlerts.filter((a) => a.kind === 'delegation');
      assert.strictEqual(delegation.length, 3);
      for (const alert of delegation) {
        assert.strictEqual(alert.level, 'low');
      }
      const mass = savedAlerts.filter((a) => a.kind === 'mass-delegation');
      assert.strictEqual(mass.length, 1);
      assert.strictEqual(mass[0].level, 'low');
    });
  });
});
