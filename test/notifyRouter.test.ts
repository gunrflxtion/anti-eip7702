import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolveChatId, routeNotifyEvent } from '../src/notifyRouter.js';
import { parseWatchEntries } from '../src/watchEntries.js';
import type { Eip7702Alert } from '../src/types.js';
import type { NotifyEvent } from '../src/notify/types.js';

const WALLET = '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09';
const OTHER = '0x2222222222222222222222222222222222222222';

function alert(eoa: string | null): Eip7702Alert {
  return {
    id: 'x',
    level: 'high',
    kind: 'tx-alert',
    eoa,
    delegate: OTHER,
    reason: 'r',
    txHash: null,
    blockNumber: 1,
    createdAt: new Date().toISOString(),
  };
}

function event(): NotifyEvent {
  return { kind: 'alert', level: 'high', title: 't', body: 'b' };
}

describe('notify routing (owner chat id wins, global is the fallback)', () => {
  test('wallet with an owner chat id routes there, ignoring the global', () => {
    const entries = parseWatchEntries(`${WALLET}:alice:123456789`);
    assert.strictEqual(resolveChatId(entries, alert(WALLET), '999'), '123456789');
  });

  test('wallet without a chat id falls back to the global chat id', () => {
    const entries = parseWatchEntries(`${WALLET}:alice`);
    assert.strictEqual(resolveChatId(entries, alert(WALLET), '999'), '999');
  });

  test('unlisted wallet falls back to the global chat id', () => {
    const entries = parseWatchEntries(`${WALLET}:alice:123`);
    assert.strictEqual(resolveChatId(entries, alert(OTHER), '999'), '999');
  });

  test('no owner chat id and no global means dashboard only (null)', () => {
    const entries = parseWatchEntries(`${WALLET}:alice`);
    assert.strictEqual(resolveChatId(entries, alert(WALLET), undefined), null);
  });

  test('chain-wide alert (eoa null) uses the global chat id', () => {
    const entries = parseWatchEntries(`${WALLET}:alice:123`);
    assert.strictEqual(resolveChatId(entries, alert(null), '999'), '999');
  });

  test('routeNotifyEvent attaches the resolved chat id', () => {
    const entries = parseWatchEntries(`${WALLET}:alice:123456789`);
    const routed = routeNotifyEvent(event(), entries, alert(WALLET), '999');
    assert.strictEqual(routed.chatId, '123456789');
    const fallback = routeNotifyEvent(event(), entries, alert(OTHER), '999');
    assert.strictEqual(fallback.chatId, '999');
  });
});
