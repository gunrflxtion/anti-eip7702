// Tests for the POST rate limit (OC-7). In its own file so the window
// counter starts fresh: node:test runs each file in its own process.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from '../src/server.js';

describe('POST rate limit', () => {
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

  test('the 61st POST in a minute gets 429', async () => {
    let lastStatus = 0;
    for (let i = 0; i < 61; i++) {
      const res = await fetch(`${base}/api/agents`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      lastStatus = res.status;
    }
    assert.strictEqual(lastStatus, 429);
  });
});
