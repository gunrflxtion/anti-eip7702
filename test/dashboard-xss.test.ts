// Tests for the dashboard XSS fix: the escapeHtml helper in
// public/app.js, and a static check that every value interpolated
// into an innerHTML template goes through it.
// NOTE 2 Dec 2026: the token-scanner UI was removed from the dashboard
// (the build is user-focused now), so the audit-card sites
// (check.detail, value) no longer exist and are not asserted here.
// The POST count is 1 now: only /api/check-delegation remains.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const APP_JS = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'public',
  'app.js',
);

function loadEscapeHtml(source: string): (value: unknown) => string {
  const match = source.match(/function escapeHtml\(value\) \{[\s\S]*?\n\}/);
  assert.ok(match, 'escapeHtml not found in app.js');
  return vm.runInContext(`(${match[0]})`, vm.createContext({})) as (
    value: unknown,
  ) => string;
}

describe('escapeHtml', () => {
  test('neutralizes a revert-reason img payload', async () => {
    const source = await fs.readFile(APP_JS, 'utf8');
    const escapeHtml = loadEscapeHtml(source);
    assert.strictEqual(
      escapeHtml('<img src=x onerror=alert(1)>'),
      '&lt;img src=x onerror=alert(1)&gt;',
    );
    assert.strictEqual(
      escapeHtml('"><svg onload=alert(1)>'),
      '&quot;&gt;&lt;svg onload=alert(1)&gt;',
    );
    assert.strictEqual(escapeHtml('a & b'), 'a &amp; b');
    assert.strictEqual(escapeHtml("it's"), 'it&#39;s');
    assert.strictEqual(escapeHtml(null), '');
    assert.strictEqual(escapeHtml(123), '123');
  });

  test('no unescaped value reaches innerHTML', async () => {
    const source = await fs.readFile(APP_JS, 'utf8');
    // Every value that used to flow into innerHTML raw must now go
    // through escapeHtml. These are the exact sites of the XSS fix.
    // NOTE 2 Dec 2026: the alert EOA and delegate now reach innerHTML
    // through the addressLink() helper in app.js, which escapes its
    // parameter (escapeHtml(address)) in both the href and the text.
    // The test asserts the helper escapes AND that both call sites
    // go through it, instead of the old inline escapeHtml(alert.*).
    for (const site of [
      'escapeHtml(reason)',
      'escapeHtml(delegate)',
      'escapeHtml(address)',
      'addressLink(alert.eoa)',
      'addressLink(alert.delegate)',
      'escapeHtml(agent.address)',
      'escapeHtml(decision.agentAddress)',
      'escapeHtml(decision.address)',
    ]) {
      assert.ok(source.includes(site), `missing escaped site: ${site}`);
    }
    // And the raw forms must be gone.
    for (const raw of [
      '${reason}',
      '${delegate}',
      '${alert.eoa}',
      '${alert.delegate}',
      '${agent.address}',
      '${decision.agentAddress}',
      '${decision.address}',
    ]) {
      assert.ok(!source.includes(raw), `unescaped interpolation remains: ${raw}`);
    }
  });
});

describe('dashboard token (A-01)', () => {
  test('the POST endpoint sends the stored token as an Authorization header', async () => {
    const source = await fs.readFile(APP_JS, 'utf8');
    // The POST fetch must spread authHeaders() into its headers,
    // otherwise a server with DASHBOARD_TOKEN set answers 401 to the
    // dashboard's own form.
    const posts = source.match(/headers: \{ 'Content-Type': 'application\/json', \.\.\.authHeaders\(\) \}/g);
    assert.ok(posts, 'no POST fetch spreads authHeaders()');
    assert.strictEqual(posts.length, 1, `expected 1 POST fetch with authHeaders(), got ${posts.length}`);
    assert.ok(source.includes('Authorization: `Bearer ${token}`'), 'authHeaders() must build a Bearer header');
    assert.ok(source.includes("sessionStorage.getItem('dashboardToken')"), 'token must be read from sessionStorage');
  });
});
