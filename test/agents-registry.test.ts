import { test, describe } from 'node:test';
import assert from 'node:assert';
import {
  listAgents,
  getAgent,
  upsertAgent,
  recordDelegation,
  recordRevocation,
  SEED_AGENT_A_ADDRESS,
  SEED_AGENT_B_ADDRESS,
  SEED_AGENT_C_ADDRESS,
} from '../src/agents/registry.js';
import { KERNEL_V3_3, CALIBUR_V1_1 } from '../src/agents/policy.js';
import type { WalletAgent } from '../src/agents/types.js';

const NEW_AGENT_ADDRESS = '0x4444444444444444444444444444444444444444';

function makeAgent(address: string, owner: WalletAgent['owner'] = 'personal'): WalletAgent {
  return {
    address,
    owner,
    policy: {
      allowDelegates: [],
      denyChainIdZero: true,
      denyUnverified: false,
      denyAllDelegation: false,
      defaultDecision: 'WARN',
      actionMap: { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'REVOKE' },
    },
    memory: { delegations: [], revoked: [], keyCompromised: false },
  };
}

describe('agents registry', () => {
  test('seeds exactly 3 demo agents with distinct addresses', () => {
    const agents = listAgents();
    assert.strictEqual(agents.length, 3);
    const addresses = agents.map((a) => a.address.toLowerCase());
    assert.strictEqual(new Set(addresses).size, 3);
    assert.deepStrictEqual(
      agents.map((a) => a.owner),
      ['personal', 'degen', 'exchange'],
    );
    assert.ok(agents.every((a) => a.memory.keyCompromised === false));
  });

  test('seed A personal allows Kernel and Calibur v1.1.0', () => {
    const a = getAgent(SEED_AGENT_A_ADDRESS);
    assert.ok(a);
    assert.strictEqual(a.owner, 'personal');
    assert.strictEqual(a.policy.denyChainIdZero, true);
    assert.strictEqual(a.policy.defaultDecision, 'WARN');
    assert.deepStrictEqual(a.policy.allowDelegates, [KERNEL_V3_3, CALIBUR_V1_1]);
    assert.deepStrictEqual(a.policy.actionMap, { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'REVOKE' });
  });

  test('seed B degen denies unverified and caps delegate age at 100 blocks', () => {
    const b = getAgent(SEED_AGENT_B_ADDRESS);
    assert.ok(b);
    assert.strictEqual(b.owner, 'degen');
    assert.strictEqual(b.policy.denyUnverified, true);
    assert.strictEqual(b.policy.maxDelegateAgeBlocks, 100);
    assert.strictEqual(b.policy.defaultDecision, 'WARN');
    assert.deepStrictEqual(b.policy.allowDelegates, []);
  });

  test('seed C exchange denies all delegation and pauses deposits on block', () => {
    const c = getAgent(SEED_AGENT_C_ADDRESS);
    assert.ok(c);
    assert.strictEqual(c.owner, 'exchange');
    assert.strictEqual(c.policy.denyAllDelegation, true);
    assert.strictEqual(c.policy.defaultDecision, 'BLOCK');
    assert.strictEqual(c.policy.actionMap.BLOCK, 'PAUSE_DEPOSITS');
  });

  test('getAgent is case-insensitive and returns undefined for unknown addresses', () => {
    assert.ok(getAgent(SEED_AGENT_A_ADDRESS.toLowerCase()));
    assert.ok(getAgent(SEED_AGENT_A_ADDRESS.toUpperCase()));
    assert.strictEqual(getAgent('0x9999999999999999999999999999999999999999'), undefined);
  });

  test('upsertAgent adds a new agent and replaces on the same address', () => {
    const before = listAgents().length;
    upsertAgent(makeAgent(NEW_AGENT_ADDRESS, 'degen'));
    assert.strictEqual(listAgents().length, before + 1);
    assert.strictEqual(getAgent(NEW_AGENT_ADDRESS)?.owner, 'degen');
    upsertAgent(makeAgent(NEW_AGENT_ADDRESS, 'exchange'));
    assert.strictEqual(listAgents().length, before + 1);
    assert.strictEqual(getAgent(NEW_AGENT_ADDRESS)?.owner, 'exchange');
  });

  test('recordDelegation fills memory and recordRevocation moves it to revoked', () => {
    const b = getAgent(SEED_AGENT_B_ADDRESS);
    assert.ok(b);
    assert.deepStrictEqual(b.memory.delegations, []);
    recordDelegation(SEED_AGENT_B_ADDRESS, KERNEL_V3_3);
    assert.strictEqual(b.memory.delegations.length, 1);
    assert.strictEqual(b.memory.delegations[0].delegate, KERNEL_V3_3);
    assert.strictEqual(b.memory.delegations[0].blockNumber, null);
    recordDelegation(SEED_AGENT_B_ADDRESS, KERNEL_V3_3);
    assert.strictEqual(b.memory.delegations.length, 1);
    recordRevocation(SEED_AGENT_B_ADDRESS);
    assert.deepStrictEqual(b.memory.delegations, []);
    assert.deepStrictEqual(b.memory.revoked, [KERNEL_V3_3]);
  });

  test('recordDelegation and recordRevocation ignore unknown addresses', () => {
    const before = listAgents().map((a) => a.address);
    recordDelegation('0x9999999999999999999999999999999999999999', KERNEL_V3_3);
    recordRevocation('0x9999999999999999999999999999999999999999');
    assert.deepStrictEqual(listAgents().map((a) => a.address), before);
  });
});
