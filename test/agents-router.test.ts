import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { onAlert } from '../src/agents/router.js';
import { getAgent } from '../src/agents/registry.js';
import { loadAgentDecisions } from '../src/store.js';
import type { Eip7702Alert } from '../src/types.js';

const EOA = '0xD1a8b5B354Efa117b55b26e9682988009E948128';
const KERNEL = '0xd6CEDDe84be40893d153Be9d467CD6aD37875b28';

const DATA_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'data',
);
const DECISIONS_FILE = path.join(DATA_DIR, 'agent-decisions.json');

describe('agents router', () => {
  const savedUrl = process.env.EXPLAINER_API_URL;

  beforeEach(() => {
    delete process.env.EXPLAINER_API_URL;
  });

  afterEach(async () => {
    try {
      await fs.writeFile(DECISIONS_FILE, '[]', 'utf8');
    } catch {}
    if (savedUrl === undefined) delete process.env.EXPLAINER_API_URL;
    else process.env.EXPLAINER_API_URL = savedUrl;
  });

  test('one Kernel delegation alert fans out to 3 decisions', async () => {
    const alert = {
      id: 'tx:0xabc:0xdef',
      level: 'medium',
      kind: 'delegation',
      eoa: EOA,
      delegate: KERNEL,
      reason: 'EIP-7702 delegation to Kernel v3.3',
      txHash: '0xabc',
      blockNumber: 123,
      createdAt: new Date().toISOString(),
      facts: {
        chainId: 1n,
        delegate: KERNEL,
        bytecodeSize: 24468,
        verified: true,
        delegateAgeBlocks: 0,
      },
    } as unknown as Eip7702Alert;

    const decisions = await onAlert(alert);
    assert.strictEqual(decisions.length, 3);

    const byDecision = new Map(decisions.map((d) => [d.decision, d]));
    assert.strictEqual(byDecision.get('ALLOW')?.ruleIds[0], 'allowlisted');
    assert.strictEqual(byDecision.get('WARN')?.ruleIds[0], 'default');
    assert.strictEqual(byDecision.get('BLOCK')?.ruleIds[0], 'deny-all');

    // Every decision records which agent made it and which EOA it is about.
    const agentAddresses = new Set(decisions.map((d) => d.agentAddress));
    assert.strictEqual(agentAddresses.size, 3);
    for (const decision of decisions) {
      assert.strictEqual(decision.address, EOA);
      assert.strictEqual(decision.source, 'fallback');
    }

    // Decisions are persisted, and the delegation is recorded in memory.
    const stored = (await loadAgentDecisions()).filter(
      (d) => d.address === EOA,
    );
    assert.strictEqual(stored.length, 3);
    for (const decision of decisions) {
      const agent = getAgent(decision.agentAddress);
      assert.ok(agent, `agent ${decision.agentAddress} exists`);
      assert.ok(
        agent.memory.delegations.some(
          (entry) =>
            entry.delegate.toLowerCase() === KERNEL.toLowerCase(),
        ),
        'delegation recorded in agent memory',
      );
    }
  });
});
