// Tests for the dashboard XSS fix: the escapeHtml helper in
// public/app.js, and a static check that every value interpolated
// into an innerHTML template goes through it.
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
    for (const site of [
      'escapeHtml(check.detail)',
      'escapeHtml(value)',
      'escapeHtml(reason)',
      'escapeHtml(delegate)',
      'escapeHtml(alert.eoa)',
      'escapeHtml(alert.delegate)',
      'escapeHtml(agent.address)',
      'escapeHtml(decision.agentAddress)',
      'escapeHtml(decision.address)',
    ]) {
      assert.ok(source.includes(site), `missing escaped site: ${site}`);
    }
    // And the raw forms must be gone.
    for (const raw of [
      '${check.detail}',
      '${value}',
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
