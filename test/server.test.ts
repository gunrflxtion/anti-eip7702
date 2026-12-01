// Tests for the dashboard server's listen host default and the POST
// token gate. Spins up a real server on an ephemeral port; no RPC.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, getListenHost } from '../src/server.js';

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

  beforeEach(async () => {
    savedToken = process.env.DASHBOARD_TOKEN;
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
});
