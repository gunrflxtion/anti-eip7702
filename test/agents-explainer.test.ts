import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { explain } from '../src/agents/explainer.js';
import type { ExplainInput } from '../src/agents/explainer.js';
import type { Eip7702Alert } from '../src/types.js';
import type { Policy } from '../src/agents/types.js';

const EOA = '0xD1a8b5B354Efa117b55b26e9682988009E948128';
const KERNEL = '0xd6CEDDe84be40893d153Be9d467CD6aD37875b28';

const BASE_POLICY: Policy = {
  allowDelegates: [],
  denyChainIdZero: true,
  denyUnverification: 'unknown',
  denyAllDelegation: false,
  defaultDecision: 'WARN',
  actionMap: { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'REVOKE' },
};

function makeInput(overrides: Partial<ExplainInput> = {}): ExplainInput {
  const alert: Eip7702Alert = {
    id: 'test:1',
    level: 'high',
    kind: 'delegation',
    eoa: EOA,
    delegate: KERNEL,
    reason: 'Delegation to an unknown contract',
    txHash: null,
    blockNumber: 123,
    createdAt: new Date().toISOString(),
  };
  return {
    alert,
    decision: 'WARN',
    ruleIds: ['default'],
    policy: BASE_POLICY,
    memory: { delegations: [], revoked: [], keyCompromised: false },
    facts: {
      chainId: 1n,
      delegate: KERNEL,
      bytecodeSize: 24468,
      verification: 'verified',
      delegateAgeBlocks: 0,
    },
    agentAddress: '0x1111111111111111111111111111111111111111',
    ...overrides,
  };
}

// Minimal OpenAI-compatible chat completions stub: always answers with
// the given JSON object as the message content.
function startStubServer(reply: Record<string, unknown>) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify(reply) } }],
      }),
    );
  });
  return new Promise<{ url: string; close: () => Promise<void> }>(
    (resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as AddressInfo;
        resolve({
          url: `http://127.0.0.1:${port}/v1/chat/completions`,
          close: () =>
            new Promise<void>((done) => {
              server.close(() => done());
            }),
        });
      });
    },
  );
}

describe('agents explainer', () => {
  const savedUrl = process.env.EXPLAINER_API_URL;
  const savedKey = process.env.EXPLAINER_API_KEY;
  const savedModel = process.env.EXPLAINER_MODEL;
  let stub: { url: string; close: () => Promise<void> } | null = null;

  beforeEach(() => {
    delete process.env.EXPLAINER_API_URL;
    delete process.env.EXPLAINER_API_KEY;
    delete process.env.EXPLAINER_MODEL;
  });

  afterEach(async () => {
    if (stub) {
      await stub.close();
      stub = null;
    }
    if (savedUrl === undefined) delete process.env.EXPLAINER_API_URL;
    else process.env.EXPLAINER_API_URL = savedUrl;
    if (savedKey === undefined) delete process.env.EXPLAINER_API_KEY;
    else process.env.EXPLAINER_API_KEY = savedKey;
    if (savedModel === undefined) delete process.env.EXPLAINER_MODEL;
    else process.env.EXPLAINER_MODEL = savedModel;
  });

  test('empty URL falls back without a request', async () => {
    const result = await explain(makeInput());
    assert.strictEqual(result.source, 'fallback');
    assert.strictEqual(result.confidence, 0.5);
    assert.strictEqual(result.decision, 'WARN');
    assert.strictEqual(result.action, 'MONITOR');
    assert.strictEqual(result.headline, 'Delegation to an unknown contract');
    assert.deepStrictEqual(result.ruleIds, ['default']);
    assert.strictEqual(result.address, EOA);
  });

  test('valid LLM reply is used and decision and action stay unchanged', async () => {
    stub = await startStubServer({
      address: EOA,
      decision: 'WARN',
      headline: 'This delegation is only monitored.',
      ruleIds: ['default'],
      reasons: ['rule default triggered this decision'],
      action: 'MONITOR',
      confidence: 0.7,
    });
    process.env.EXPLAINER_API_URL = stub.url;
    const result = await explain(makeInput());
    assert.strictEqual(result.source, 'llm');
    assert.strictEqual(result.decision, 'WARN');
    assert.strictEqual(result.action, 'MONITOR');
    assert.strictEqual(result.headline, 'This delegation is only monitored.');
    assert.strictEqual(result.confidence, 0.7);
  });

  test('LLM reply that changes the decision is rejected to fallback', async () => {
    stub = await startStubServer({
      address: EOA,
      decision: 'BLOCK',
      headline: 'This delegation is blocked.',
      ruleIds: ['default'],
      reasons: ['rule default triggered this decision'],
      action: 'REVOKE',
      confidence: 0.95,
    });
    process.env.EXPLAINER_API_URL = stub.url;
    const result = await explain(makeInput());
    assert.strictEqual(result.source, 'fallback');
    assert.strictEqual(result.decision, 'WARN');
    assert.strictEqual(result.action, 'MONITOR');
  });

  test('LLM reply with ruleIds outside the input is rejected to fallback', async () => {
    stub = await startStubServer({
      address: EOA,
      decision: 'WARN',
      headline: 'This delegation is only monitored.',
      ruleIds: ['deny-all'],
      reasons: ['rule deny-all triggered this decision'],
      action: 'MONITOR',
      confidence: 0.7,
    });
    process.env.EXPLAINER_API_URL = stub.url;
    const result = await explain(makeInput());
    assert.strictEqual(result.source, 'fallback');
    assert.strictEqual(result.decision, 'WARN');
  });

  test('MOVE_FUNDS without BLOCK plus critical or compromised key falls back', async () => {
    const moveFundsPolicy: Policy = {
      ...BASE_POLICY,
      actionMap: { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'MOVE_FUNDS' },
    };
    stub = await startStubServer({
      address: EOA,
      decision: 'BLOCK',
      headline: 'Funds moved to a safe address.',
      ruleIds: ['deny-all'],
      reasons: ['rule deny-all triggered this decision'],
      action: 'MOVE_FUNDS',
      confidence: 0.95,
    });
    process.env.EXPLAINER_API_URL = stub.url;
    // Alert level is high (not critical) and the key is not compromised,
    // so MOVE_FUNDS is not allowed even though the action matches the map.
    const result = await explain(
      makeInput({
        decision: 'BLOCK',
        ruleIds: ['deny-all'],
        policy: moveFundsPolicy,
      }),
    );
    assert.strictEqual(result.source, 'fallback');
    assert.strictEqual(result.decision, 'BLOCK');
    assert.strictEqual(result.action, 'MOVE_FUNDS');
  });
});
