// Tests for the dashboard server's listen host default and the POST
// token gate. Spins up a real server on an ephemeral port; no RPC.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer, getListenHost, isValidBearerToken } from '../src/server.js';

describe('isValidBearerToken', () => {
  test('exact match passes, anything else fails', () => {
    assert.strictEqual(isValidBearerToken('Bearer test-secret', 'test-secret'), true);
    assert.strictEqual(isValidBearerToken('Bearer wrong', 'test-secret'), false);
    assert.strictEqual(isValidBearerToken('Bearer test-secre', 'test-secret'), false);
    assert.strictEqual(isValidBearerToken('Bearer test-secretx', 'test-secret'), false);
    assert.strictEqual(isValidBearerToken('', 'test-secret'), false);
    assert.strictEqual(isValidBearerToken('test-secret', 'test-secret'), false);
  });
});

describe('getListenHost', () => {
  test('defaults to loopback', () => {
    assert.strictEqual(getListenHost({}), '127.0.0.1');
    assert.strictEqual(getListenHost({ HOST: '' }), '127.0.0.1');
    assert.strictEqual(getListenHost({ HOST: '   ' }), '127.0.0.1');
  });

  test('honors HOST when set', () => {
    assert.strictEqual(getListenHost({ HOST: '0.0.0.0' }), '0.0.0.0');
  });
});

describe('POST token gate', () => {
  let savedToken: string | undefined;
  let server: ReturnType<typeof createServer>;
  let base: string;
  let port: number;

  beforeEach(async () => {
    savedToken = process.env.DASHBOARD_TOKEN;
    server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    port = addr.port;
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    if (savedToken === undefined) delete process.env.DASHBOARD_TOKEN;
    else process.env.DASHBOARD_TOKEN = savedToken;
  });

  test('without a token set, POSTs work as before', async () => {
    delete process.env.DASHBOARD_TOKEN;
    const res = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    // An invalid body reaches the handler (400), not an auth wall (401).
    assert.strictEqual(res.status, 400);
  });

  test('with a token set, POSTs without it get 401 and GETs stay open', async () => {
    process.env.DASHBOARD_TOKEN = 'test-secret';
    const noAuth = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(noAuth.status, 401);
    const wrongAuth = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(wrongAuth.status, 401);
    const get = await fetch(`${base}/api/agents`);
    assert.strictEqual(get.status, 200);
  });

  test('with a token set, the right Bearer token reaches the handler', async () => {
    process.env.DASHBOARD_TOKEN = 'test-secret';
    const res = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-secret' },
      body: JSON.stringify({}),
    });
    assert.strictEqual(res.status, 400);
  });

  test('a body over the 1 MB cap gets 413', async () => {
    delete process.env.DASHBOARD_TOKEN;
    const res = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'x'.repeat(1_000_001),
    });
    assert.strictEqual(res.status, 413);
  });

  test('a malformed absolute-form request target gets 400 and the server survives', async () => {
    delete process.env.DASHBOARD_TOKEN;
    // A raw absolute-form target with an invalid port: new URL throws on
    // it, and before the A-00 fix that uncaught throw killed the server.
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: 'http://localhost:99999/', method: 'GET' },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.strictEqual(status, 400);
    // The server is still alive and serving.
    const health = await fetch(`${base}/api/health`);
    assert.strictEqual(health.status, 200);
  });

  test('upsert rejects a malformed memory entry and accepts a valid one', async () => {
    delete process.env.DASHBOARD_TOKEN;
    const agentBody = {
      address: '0x4444444444444444444444444444444444444444',
      owner: 'personal',
      policy: {
        allowDelegates: [],
        denyChainIdZero: true,
        denyUnverified: false,
        denyAllDelegation: false,
        defaultDecision: 'WARN',
        actionMap: { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'REVOKE' },
      },
    };
    const badDelegation = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...agentBody,
        memory: { delegations: [{ delegate: null, blockNumber: null }], revoked: [], keyCompromised: false },
      }),
    });
    assert.strictEqual(badDelegation.status, 400);
    const badRevoked = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...agentBody,
        memory: { delegations: [], revoked: ['not-an-address'], keyCompromised: false },
      }),
    });
    assert.strictEqual(badRevoked.status, 400);
    const good = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...agentBody,
        memory: { delegations: [], revoked: [], keyCompromised: false },
      }),
    });
    assert.strictEqual(good.status, 200);
  });

  test('explain rejects a malformed memory entry', async () => {
    delete process.env.DASHBOARD_TOKEN;
    const res = await fetch(`${base}/api/explain`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        alert: {
          id: 'x', level: 'high', kind: 'delegation',
          eoa: '0x1111111111111111111111111111111111111111',
          delegate: '0xd6CEDDe84be40893d153Be9d467CD6aD37875b28',
          reason: 'test', txHash: null, blockNumber: 1,
          createdAt: new Date().toISOString(),
        },
        decision: 'WARN',
        policy: {
          allowDelegates: [],
          denyChainIdZero: true,
          denyUnverified: false,
          denyAllDelegation: false,
          defaultDecision: 'WARN',
          actionMap: { ALLOW: 'DISMISS', WARN: 'MONITOR', BLOCK: 'REVOKE' },
        },
        memory: { delegations: [{ delegate: null, blockNumber: null }], revoked: [], keyCompromised: false },
      }),
    });
    assert.strictEqual(res.status, 400);
  });
});

describe('POST CSRF gate', () => {
  let server: ReturnType<typeof createServer>;
  let base: string;

  beforeEach(async () => {
    delete process.env.DASHBOARD_TOKEN;
    server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    base = `http://127.0.0.1:${addr.port}`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  test('a foreign Origin with a form content type gets 403', async () => {
    const res = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: 'https://evil.example.com' },
      body: '{}',
    });
    assert.strictEqual(res.status, 403);
  });

  test('no Origin and a form content type gets 403', async () => {
    const res = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    });
    assert.strictEqual(res.status, 403);
  });

  test('a matching Origin passes the gate even with a form content type', async () => {
    const res = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Origin: base },
      body: '{}',
    });
    // Reaches the handler: an empty body is a 400, not a 403.
    assert.strictEqual(res.status, 400);
  });

  test('no Origin with a JSON content type passes the gate', async () => {
    const res = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.strictEqual(res.status, 400);
  });

  test('the SSE feed carries no Access-Control-Allow-Origin header', async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events`, { signal: controller.signal });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.headers.get('access-control-allow-origin'), null);
    controller.abort();
  });
});
