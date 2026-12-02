// The dashboard is user-focused (2 Dec 2026, user correction): it shows
// the user's own locked wallet, not a random token scanner and not the
// whole chain. Static checks on the served HTML + JS.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

describe('dashboard is user-focused, no random scanner', () => {
  test('no scanner UI remains in index.html', async () => {
    const html = await fs.readFile(path.join(DIR, 'index.html'), 'utf8');
    for (const gone of [
      'Bonus scanner',
      'panel-honeypot',
      'auditCardTemplate',
      'On-Demand Audit',
      'Live Audit Feed',
      'auditCount',
      'Honeypot Detector',
      'honeypot detector',
    ]) {
      assert.ok(!html.includes(gone), `scanner UI remains in index.html: ${gone}`);
    }
  });

  test('Locked Wallets is first, before the on-demand check', async () => {
    const html = await fs.readFile(path.join(DIR, 'index.html'), 'utf8');
    assert.ok(html.includes('My Wallet'), 'My Wallet tab missing');
    assert.ok(html.includes('Locked Wallets'), 'Locked Wallets section missing');
    const watchlistAt = html.indexOf('id="watchlistSection"');
    const checkAt = html.indexOf('id="delegationForm"');
    assert.ok(watchlistAt > 0 && checkAt > 0, 'sections missing');
    assert.ok(watchlistAt < checkAt, 'Locked Wallets must come before the on-demand check');
    const feedAt = html.indexOf('Alerts for your wallets');
    assert.ok(feedAt > checkAt, 'wallet alerts feed must come after the check');
  });

  test('alerts feed only shows locked-wallet alerts', async () => {
    const js = await fs.readFile(path.join(DIR, 'app.js'), 'utf8');
    assert.ok(!js.includes('loadInitialAudits'), 'audit loader still present');
    assert.ok(!js.includes('addAuditToFeed'), 'audit feed still present');
    assert.ok(js.includes('lockedWalletSet'), 'locked-wallet filter set missing');
    assert.ok(
      js.includes('if (!alert.eoa || !lockedWalletSet.has(alert.eoa.toLowerCase())) return;'),
      'feed filter guard missing',
    );
    // The watchlist loads before alerts, so the filter set exists first.
    const watchAt = js.indexOf('await loadWatchlist()');
    const alertsAt = js.indexOf('loadInitialAlerts()');
    assert.ok(watchAt > 0 && alertsAt > 0 && watchAt < alertsAt, 'watchlist must load before alerts');
  });
});
