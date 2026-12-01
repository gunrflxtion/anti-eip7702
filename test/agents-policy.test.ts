import { test, describe } from 'node:test';
import assert from 'node:assert';
import { evaluatePolicy, KNOWN_SWEEPERS, KERNEL_V3_3, CALIBUR_V1_1 } from '../src/agents/policy.js';
import { listAgents } from '../src/agents/registry.js';
import type { AlertFacts, Policy, WalletAgent } from '../src/agents/types.js';
import type { Eip7702Alert } from '../src/types.js';

const EOA = '0xD1a8b5B354Efa117b55b26e9682988009E948128';
const UNKNOWN_DELEGATE = '0x1234567890123456789012345678901234567890';
const SMALL_UNKNOWN_DELEGATE = '0x2345678901234567890123456789012345678901';

function makePolicy(overrides: Partial<Policy> = {}): Policy {
  return {
    allowDelegates: [],
    denyChainIdZero: true,
    denyUnverification: 'unknown',
    denyAllDelegation: false,
    defaultDecision: 'WARN',
    actionMap: { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'REVOKE' },
    ...overrides,
  };
}

function makeAgent(policy: Policy, address = EOA): WalletAgent {
  return {
    address,
    owner: 'personal',
    policy,
    memory: { delegations: [], revoked: [], keyCompromised: false },
  };
}

function makeFacts(overrides: Partial<AlertFacts> = {}): AlertFacts {
  return {
    chainId: 1n,
    delegate: UNKNOWN_DELEGATE,
    bytecodeSize: 5000,
    verification: 'unknown',
    delegateAgeBlocks: 0,
    ...overrides,
  };
}

function makeAlert(overrides: Partial<Eip7702Alert> = {}, facts: AlertFacts | null = makeFacts()): Eip7702Alert {
  return {
    id: 'tx:0xabc:0xdef',
    level: 'medium',
    kind: 'delegation',
    eoa: EOA,
    delegate: UNKNOWN_DELEGATE,
    reason: 'test alert',
    txHash: '0xabc',
    blockNumber: 100,
    createdAt: new Date().toISOString(),
    ...(facts === null ? {} : { facts }),
    ...overrides,
  };
}

describe('evaluatePolicy', () => {
  test('rule 1 deny-all blocks a delegation', () => {
    const agent = makeAgent(makePolicy({ denyAllDelegation: true }));
    const d = evaluatePolicy(agent, makeAlert());
    assert.strictEqual(d.decision, 'BLOCK');
    assert.deepStrictEqual(d.ruleIds, ['deny-all']);
    assert.strictEqual(d.confidence, 0.95);
    assert.strictEqual(d.action, 'REVOKE');
    assert.strictEqual(d.agentAddress, EOA);
    assert.strictEqual(d.address, EOA);
    assert.strictEqual(d.source, 'engine');
  });

  test('rule 1 only fires for kind delegation', () => {
    const agent = makeAgent(makePolicy({ denyAllDelegation: true }));
    const d = evaluatePolicy(agent, makeAlert({ kind: 'mass-delegation' }));
    assert.strictEqual(d.decision, 'WARN');
    assert.deepStrictEqual(d.ruleIds, ['default']);
  });

  test('rule 2 chain-id-zero blocks when denyChainIdZero is true', () => {
    const agent = makeAgent(makePolicy());
    const d = evaluatePolicy(agent, makeAlert({}, makeFacts({ chainId: 0n })));
    assert.strictEqual(d.decision, 'BLOCK');
    assert.deepStrictEqual(d.ruleIds, ['chain-id-zero']);
    assert.strictEqual(d.confidence, 0.95);
  });

  test('rule 2 is skipped when denyChainIdZero is false', () => {
    const agent = makeAgent(makePolicy({ denyChainIdZero: false }));
    const d = evaluatePolicy(agent, makeAlert({}, makeFacts({ chainId: 0n })));
    assert.deepStrictEqual(d.ruleIds, ['default']);
  });

  test('rule 3 known-sweeper blocks and beats the allowlist', () => {
    const sweeper = KNOWN_SWEEPERS[0];
    const agent = makeAgent(makePolicy({ allowDelegates: [sweeper] }));
    const alert = makeAlert({ delegate: sweeper }, makeFacts({ delegate: sweeper }));
    const d = evaluatePolicy(agent, alert);
    assert.strictEqual(d.decision, 'BLOCK');
    assert.deepStrictEqual(d.ruleIds, ['known-sweeper']);
    assert.strictEqual(d.confidence, 0.95);
  });

  test('rule 4 allowlisted allows a known good delegate', () => {
    const agent = makeAgent(makePolicy({ allowDelegates: [KERNEL_V3_3] }));
    const alert = makeAlert({ delegate: KERNEL_V3_3 }, makeFacts({ delegate: KERNEL_V3_3, verification: 'verified', bytecodeSize: 24500 }));
    const d = evaluatePolicy(agent, alert);
    assert.strictEqual(d.decision, 'ALLOW');
    assert.deepStrictEqual(d.ruleIds, ['allowlisted']);
    assert.strictEqual(d.confidence, 0.9);
    assert.strictEqual(d.action, 'DISMISS');
  });

  test('rule 5 unverified-small warns when denyUnverified is true', () => {
    const agent = makeAgent(makePolicy({ denyUnverified: true }));
    const alert = makeAlert(
      { delegate: SMALL_UNKNOWN_DELEGATE },
      makeFacts({ delegate: SMALL_UNKNOWN_DELEGATE, verification: 'unknown', bytecodeSize: 800 }),
    );
    const d = evaluatePolicy(agent, alert);
    assert.strictEqual(d.decision, 'WARN');
    assert.deepStrictEqual(d.ruleIds, ['unverified-small']);
    assert.strictEqual(d.confidence, 0.7);
    assert.strictEqual(d.action, 'MONITOR');
  });

  test('rule 5 is skipped when denyUnverified is false', () => {
    const agent = makeAgent(makePolicy({ denyUnverified: false }));
    const alert = makeAlert(
      { delegate: SMALL_UNKNOWN_DELEGATE },
      makeFacts({ delegate: SMALL_UNKNOWN_DELEGATE, verification: 'unknown', bytecodeSize: 800 }),
    );
    const d = evaluatePolicy(agent, alert);
    assert.deepStrictEqual(d.ruleIds, ['default']);
  });

  test('rule 5 is skipped for verified or large delegates', () => {
    const agent = makeAgent(makePolicy({ denyUnverified: true }));
    const verified = evaluatePolicy(
      agent,
      makeAlert({ delegate: SMALL_UNKNOWN_DELEGATE }, makeFacts({ delegate: SMALL_UNKNOWN_DELEGATE, verification: 'verified', bytecodeSize: 800 })),
    );
    assert.deepStrictEqual(verified.ruleIds, ['default']);
    const large = evaluatePolicy(
      agent,
      makeAlert({ delegate: SMALL_UNKNOWN_DELEGATE }, makeFacts({ delegate: SMALL_UNKNOWN_DELEGATE, verification: 'unknown', bytecodeSize: 5000 })),
    );
    assert.deepStrictEqual(large.ruleIds, ['default']);
  });

  test('rule 6 old-unknown blocks an old unverified delegate', () => {
    const agent = makeAgent(makePolicy({ maxDelegateAgeBlocks: 100 }));
    const alert = makeAlert(
      {},
      makeFacts({ verification: 'unknown', bytecodeSize: 5000, delegateAgeBlocks: 150 }),
    );
    const d = evaluatePolicy(agent, alert);
    assert.strictEqual(d.decision, 'BLOCK');
    assert.deepStrictEqual(d.ruleIds, ['old-unknown']);
    assert.strictEqual(d.confidence, 0.7);
  });

  test('rule 6 is skipped when age is null, within limit, or verified', () => {
    const agent = makeAgent(makePolicy({ maxDelegateAgeBlocks: 100 }));
    const base = { verification: 'unknown', bytecodeSize: 5000 };
    assert.deepStrictEqual(
      evaluatePolicy(agent, makeAlert({}, makeFacts({ ...base, delegateAgeBlocks: null }))).ruleIds,
      ['default'],
    );
    assert.deepStrictEqual(
      evaluatePolicy(agent, makeAlert({}, makeFacts({ ...base, delegateAgeBlocks: 50 }))).ruleIds,
      ['default'],
    );
    assert.deepStrictEqual(
      evaluatePolicy(agent, makeAlert({}, makeFacts({ ...base, verification: 'verified', delegateAgeBlocks: 150 }))).ruleIds,
      ['default'],
    );
  });

  test('rule 7 default uses defaultDecision and its actionMap entry', () => {
    const agent = makeAgent(
      makePolicy({
        defaultDecision: 'BLOCK',
        actionMap: { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'PAUSE_DEPOSITS' },
      }),
    );
    const d = evaluatePolicy(agent, makeAlert());
    assert.strictEqual(d.decision, 'BLOCK');
    assert.deepStrictEqual(d.ruleIds, ['default']);
    assert.strictEqual(d.confidence, 0.5);
    assert.strictEqual(d.action, 'PAUSE_DEPOSITS');
  });

  test('missing facts falls to defaultDecision with reason facts unavailable', () => {
    const agent = makeAgent(makePolicy());
    const alert = makeAlert({}, null);
    assert.strictEqual(alert.facts, undefined);
    const d = evaluatePolicy(agent, alert);
    assert.strictEqual(d.decision, 'WARN');
    assert.deepStrictEqual(d.ruleIds, ['default']);
    assert.strictEqual(d.confidence, 0.5);
    assert.deepStrictEqual(d.reasons, ['facts unavailable']);
  });

  test('missing facts does not block rules that need no facts', () => {
    const denyAll = makeAgent(makePolicy({ denyAllDelegation: true }));
    assert.deepStrictEqual(evaluatePolicy(denyAll, makeAlert({}, null)).ruleIds, ['deny-all']);
    const allow = makeAgent(makePolicy({ allowDelegates: [KERNEL_V3_3] }));
    const allowAlert = makeAlert({ delegate: KERNEL_V3_3 }, null);
    assert.deepStrictEqual(evaluatePolicy(allow, allowAlert).ruleIds, ['allowlisted']);
    const sweeper = KNOWN_SWEEPERS[0];
    const sweeperAlert = makeAlert({ delegate: sweeper }, null);
    assert.deepStrictEqual(evaluatePolicy(denyAll, sweeperAlert).ruleIds, ['deny-all']);
    const plain = makeAgent(makePolicy());
    assert.deepStrictEqual(evaluatePolicy(plain, sweeperAlert).ruleIds, ['known-sweeper']);
  });

  test('demo fan-out: one Kernel delegation gives ALLOW, WARN, BLOCK across seeds', () => {
    const agents = listAgents();
    assert.strictEqual(agents.length, 3);
    const alert = makeAlert(
      { delegate: KERNEL_V3_3 },
      makeFacts({ delegate: KERNEL_V3_3, chainId: 1n, verification: 'unknown', bytecodeSize: 24500, delegateAgeBlocks: 0 }),
    );
    const decisions = agents.map((a) => evaluatePolicy(a, alert));
    assert.deepStrictEqual(
      decisions.map((d) => d.decision),
      ['ALLOW', 'WARN', 'BLOCK'],
    );
    assert.deepStrictEqual(
      decisions.map((d) => d.ruleIds[0]),
      ['allowlisted', 'default', 'deny-all'],
    );
    assert.deepStrictEqual(
      decisions.map((d) => d.action),
      ['DISMISS', 'MONITOR', 'PAUSE_DEPOSITS'],
    );
    assert.ok(decisions.every((d) => d.agentAddress !== ''));
    assert.ok(decisions.every((d) => d.address === EOA));
  });

  test('Calibur v1.1.0 is allowlisted for seed agent A', () => {
    const agentA = listAgents()[0];
    assert.ok(agentA.policy.allowDelegates.includes(CALIBUR_V1_1));
    const alert = makeAlert(
      { delegate: CALIBUR_V1_1 },
      makeFacts({ delegate: CALIBUR_V1_1, chainId: 1n, verification: 'unknown', bytecodeSize: 22000, delegateAgeBlocks: 0 }),
    );
    assert.strictEqual(evaluatePolicy(agentA, alert).decision, 'ALLOW');
  });
});
