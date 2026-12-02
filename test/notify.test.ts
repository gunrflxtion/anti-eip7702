// Tests for the notify module: env parsing, fan-out isolation,
// payload shapes (mocked fetch, no real network), timeout, and
// the alert/decision message builders.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildNotifiersFromEnv,
  buildNotifyOptionsFromEnv,
  clearNotifyCooldown,
  notifyAll,
  alertToNotifyEvent,
  decisionToNotifyEvent,
} from '../src/notify/index.js';
import { createTelegramNotifier } from '../src/notify/telegram.js';
import { createDiscordNotifier } from '../src/notify/discord.js';
import { createWebhookNotifier } from '../src/notify/webhook.js';
import type { Notifier, NotifyEvent } from '../src/notify/types.js';
import type { Eip7702Alert } from '../src/types.js';
import type { AgentDecision } from '../src/agents/types.js';

const SAMPLE_ALERT: Eip7702Alert = {
  id: 'tx:0xabc:0x1111111111111111111111111111111111111111',
  level: 'critical',
  kind: 'mass-delegation',
  eoa: null,
  delegate: '0xe6B97aA1490c93c28A14D86C13C9dc9c950643ed',
  reason: '3 EOAs delegated to the same address in 100 blocks.',
  txHash: null,
  blockNumber: 12345678,
  createdAt: new Date().toISOString(),
};

const SAMPLE_DECISION: AgentDecision = {
  address: '0x1111111111111111111111111111111111111111',
  agentAddress: '0x3333333333333333333333333333333333333333',
  decision: 'BLOCK',
  headline: 'Delegation to an unknown delegate, deny-all policy.',
  ruleIds: ['deny-all'],
  reasons: ['Policy blocks every delegation.', 'Delegate is not on the allowlist.'],
  action: 'PAUSE_DEPOSITS',
  confidence: 0.95,
  source: 'engine',
  createdAt: new Date().toISOString(),
};

const SAMPLE_EVENT: NotifyEvent = {
  kind: 'alert',
  level: 'critical',
  title: 'CRITICAL EIP-7702 mass-delegation',
  body: '3 EOAs delegated to the same address in 100 blocks.',
};

function makeMockFetch(
  calls: { url: string; init: any }[],
  ok = true,
  status = 200,
): typeof fetch {
  const fn = async (url: any, init?: any) => {
    calls.push({ url: String(url), init });
    return { ok, status, json: async () => ({}) };
  };
  return fn as unknown as typeof fetch;
}

describe('buildNotifiersFromEnv', () => {
  test('empty env means no optional notifiers (dashboard + console only)', () => {
    assert.deepStrictEqual(buildNotifiersFromEnv({}), []);
  });

  test('Telegram token without a global chat id still builds the notifier', () => {
    // P0-2 (review 2 Dec 2026): the chat id can come per event from
    // the wallet owner's WATCH_WALLETS entry, so requiring the
    // global id here silently built zero Telegram notifiers for a
    // per-owner setup and every alert went nowhere.
    const found = buildNotifiersFromEnv({ TELEGRAM_BOT_TOKEN: '123456:ABC-DEF' });
    assert.deepStrictEqual(found.map((n) => n.name), ['telegram']);
  });

  test('Telegram token plus chat id turns Telegram on', () => {
    const found = buildNotifiersFromEnv({
      TELEGRAM_BOT_TOKEN: '123456:ABC-DEF',
      TELEGRAM_CHAT_ID: '123',
    });
    assert.deepStrictEqual(found.map((n) => n.name), ['telegram']);
  });

  test('Discord webhook URL turns Discord on', () => {
    const found = buildNotifiersFromEnv({
      DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/abc',
    });
    assert.deepStrictEqual(found.map((n) => n.name), ['discord']);
  });

  test('Webhook URL turns the generic webhook on', () => {
    const found = buildNotifiersFromEnv({ WEBHOOK_URL: 'https://example.com/hook' });
    assert.deepStrictEqual(found.map((n) => n.name), ['webhook']);
  });

  test('all three env vars turn on three notifiers, in order', () => {
    const found = buildNotifiersFromEnv({
      TELEGRAM_BOT_TOKEN: '123456:ABC-DEF',
      TELEGRAM_CHAT_ID: '123',
      DISCORD_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/abc',
      WEBHOOK_URL: 'https://example.com/hook',
    });
    assert.deepStrictEqual(found.map((n) => n.name), ['telegram', 'discord', 'webhook']);
  });
});

describe('notifyAll fan-out', () => {
  test('one channel throwing does not stop the others, and notifyAll resolves', async () => {
    const received: string[] = [];
    const ok = (name: string): Notifier => ({
      name,
      send: async () => {
        received.push(name);
      },
    });
    const failing: Notifier = {
      name: 'broken',
      send: async () => {
        throw new Error('boom');
      },
    };
    await notifyAll([ok('first'), failing, ok('second')], SAMPLE_EVENT);
    assert.deepStrictEqual(received, ['first', 'second']);
  });

  test('an empty notifier list resolves at once', async () => {
    await assert.doesNotReject(() => notifyAll([], SAMPLE_EVENT));
  });
});

describe('notifyAll level filter and cooldown', () => {
  test('events below the minimum level are dropped', async () => {
    const received: string[] = [];
    const notifier: Notifier = {
      name: 'ok',
      send: async (event) => {
        received.push(event.title);
      },
    };
    const medium: NotifyEvent = { ...SAMPLE_EVENT, level: 'medium', title: 'MEDIUM test' };
    await notifyAll([notifier], medium, { minLevel: 'high' });
    assert.deepStrictEqual(received, []);
    const critical: NotifyEvent = { ...SAMPLE_EVENT, level: 'critical', title: 'CRITICAL test' };
    await notifyAll([notifier], critical, { minLevel: 'high' });
    assert.deepStrictEqual(received, ['CRITICAL test']);
  });

  test('repeat events with the same key inside the cooldown send once, critical bypasses it', async () => {
    clearNotifyCooldown();
    const received: string[] = [];
    const notifier: Notifier = {
      name: 'ok',
      send: async (event) => {
        received.push(event.title);
      },
    };
    const first: NotifyEvent = { ...SAMPLE_EVENT, level: 'high', title: 'HIGH test', key: 'alert:0xabc' };
    await notifyAll([notifier], first, { cooldownMs: 60000 });
    await notifyAll([notifier], first, { cooldownMs: 60000 });
    assert.deepStrictEqual(received, ['HIGH test']);
    const critical: NotifyEvent = { ...SAMPLE_EVENT, level: 'critical', title: 'CRITICAL test', key: 'alert:0xabc' };
    await notifyAll([notifier], critical, { cooldownMs: 60000 });
    assert.deepStrictEqual(received, ['HIGH test', 'CRITICAL test']);
    clearNotifyCooldown();
  });

  test('a failed send does not arm the cooldown', async () => {
    clearNotifyCooldown();
    let attempts = 0;
    const notifier: Notifier = {
      name: 'broken',
      send: async () => {
        attempts++;
        throw new Error('channel down');
      },
    };
    const event: NotifyEvent = { ...SAMPLE_EVENT, level: 'high', title: 'HIGH test', key: 'alert:0xabc' };
    await notifyAll([notifier], event, { cooldownMs: 60000 });
    await notifyAll([notifier], event, { cooldownMs: 60000 });
    assert.strictEqual(attempts, 2);
    clearNotifyCooldown();
  });

  test('the cooldown expires after its window', async () => {
    clearNotifyCooldown();
    let delivered = 0;
    const notifier: Notifier = {
      name: 'ok',
      send: async () => {
        delivered++;
      },
    };
    const event: NotifyEvent = { ...SAMPLE_EVENT, level: 'high', title: 'HIGH test', key: 'alert:0xabc' };
    await notifyAll([notifier], event, { cooldownMs: 50 });
    await notifyAll([notifier], event, { cooldownMs: 50 });
    assert.strictEqual(delivered, 1);
    await new Promise((r) => setTimeout(r, 60));
    await notifyAll([notifier], event, { cooldownMs: 50 });
    assert.strictEqual(delivered, 2);
    clearNotifyCooldown();
  });

  test('buildNotifyOptionsFromEnv reads the level and cooldown', () => {
    assert.deepStrictEqual(buildNotifyOptionsFromEnv({}), { minLevel: 'low', cooldownMs: 0 });
    assert.deepStrictEqual(
      buildNotifyOptionsFromEnv({ NOTIFY_MIN_LEVEL: 'HIGH', NOTIFY_COOLDOWN_MS: '600000' }),
      { minLevel: 'high', cooldownMs: 600000 },
    );
  });
});

describe('channel payloads (mocked fetch)', () => {
  test('Telegram posts to the Bot API with chat id and text', async () => {
    const calls: { url: string; init: any }[] = [];
    const notifier = createTelegramNotifier(
      '123456:ABC-DEF',
      '123',
      makeMockFetch(calls),
    );
    await notifier.send(SAMPLE_EVENT);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(
      calls[0].url,
      'https://api.telegram.org/bot123456:ABC-DEF/sendMessage',
    );
    assert.strictEqual(calls[0].init.method, 'POST');
    const body = JSON.parse(calls[0].init.body);
    assert.strictEqual(body.chat_id, '123');
    assert.ok(body.text.includes(SAMPLE_EVENT.title));
    assert.ok(body.text.includes(SAMPLE_EVENT.body));
  });

  test('Telegram rejects on a non-2xx response', async () => {
    const notifier = createTelegramNotifier(
      '123456:ABC-DEF',
      '123',
      makeMockFetch([], false, 403),
    );
    await assert.rejects(notifier.send(SAMPLE_EVENT), /Telegram send failed: HTTP 403/);
  });

  test('Telegram with no configured chat id sends to the event chat id', async () => {
    const calls: { url: string; init: any }[] = [];
    const notifier = createTelegramNotifier(
      '123456:ABC-DEF',
      undefined,
      makeMockFetch(calls),
    );
    await notifier.send({ ...SAMPLE_EVENT, chatId: '999' });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(JSON.parse(calls[0].init.body).chat_id, '999');
  });

  test('Telegram with no chat id anywhere fails loudly instead of sending to nowhere', async () => {
    const calls: { url: string; init: any }[] = [];
    const notifier = createTelegramNotifier(
      '123456:ABC-DEF',
      undefined,
      makeMockFetch(calls),
    );
    await assert.rejects(notifier.send(SAMPLE_EVENT), /no chat id/);
    assert.strictEqual(calls.length, 0);
  });

  test('Discord posts content with the title in bold', async () => {
    const calls: { url: string; init: any }[] = [];
    const url = 'https://discord.com/api/webhooks/1/abc';
    const notifier = createDiscordNotifier(url, makeMockFetch(calls));
    await notifier.send(SAMPLE_EVENT);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, url);
    const body = JSON.parse(calls[0].init.body);
    assert.ok(body.content.startsWith(`**${SAMPLE_EVENT.title}**`));
    assert.ok(body.content.includes(SAMPLE_EVENT.body));
  });

  test('Discord suppresses mentions, even when the body says @everyone', async () => {
    const calls: { url: string; init: any }[] = [];
    const notifier = createDiscordNotifier(
      'https://discord.com/api/webhooks/1/abc',
      makeMockFetch(calls),
    );
    await notifier.send({ ...SAMPLE_EVENT, body: '@everyone funds at risk, act now' });
    const body = JSON.parse(calls[0].init.body);
    assert.ok(body.content.includes('@everyone'), 'the text itself is kept');
    assert.deepStrictEqual(body.allowed_mentions, { parse: [] });
  });

  test('Discord rejects on a non-2xx response', async () => {
    const notifier = createDiscordNotifier(
      'https://discord.com/api/webhooks/1/abc',
      makeMockFetch([], false, 404),
    );
    await assert.rejects(notifier.send(SAMPLE_EVENT), /Discord send failed: HTTP 404/);
  });

  test('Discord cuts content that is too long', async () => {
    const calls: { url: string; init: any }[] = [];
    const notifier = createDiscordNotifier(
      'https://discord.com/api/webhooks/1/abc',
      makeMockFetch(calls),
    );
    await notifier.send({ ...SAMPLE_EVENT, body: 'x'.repeat(5000) });
    const body = JSON.parse(calls[0].init.body);
    assert.ok(body.content.length <= 1903);
    assert.ok(body.content.endsWith('...'));
  });

  test('webhook posts the event itself as JSON', async () => {
    const calls: { url: string; init: any }[] = [];
    const url = 'https://example.com/hook';
    const notifier = createWebhookNotifier(url, makeMockFetch(calls));
    await notifier.send(SAMPLE_EVENT);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].url, url);
    assert.deepStrictEqual(JSON.parse(calls[0].init.body), SAMPLE_EVENT);
  });

  test('webhook rejects on a non-2xx response', async () => {
    const notifier = createWebhookNotifier(
      'https://example.com/hook',
      makeMockFetch([], false, 500),
    );
    await assert.rejects(notifier.send(SAMPLE_EVENT), /Webhook send failed: HTTP 500/);
  });

  test('a hanging request is aborted after the timeout', async () => {
    const hangingFetch = (async (_url: any, init?: any) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }) as unknown as typeof fetch;
    const notifier = createTelegramNotifier('123456:ABC-DEF', '123', hangingFetch, 50);
    const started = Date.now();
    await assert.rejects(notifier.send(SAMPLE_EVENT), /aborted/);
    assert.ok(Date.now() - started < 1000);
  });
});

describe('message builders', () => {
  test('alert event carries level, kind, reason and delegate, no em-dash', () => {
    const event = alertToNotifyEvent(SAMPLE_ALERT);
    assert.strictEqual(event.kind, 'alert');
    assert.strictEqual(event.level, 'critical');
    // Label table (2 Dec 2026): critical delegation warns critically.
    assert.strictEqual(
      event.title,
      'CRITICAL WARNING · delegation · delegate 0xe6B9...43ed',
    );
    assert.ok(event.body.includes(SAMPLE_ALERT.reason));
    assert.ok(event.body.includes(SAMPLE_ALERT.delegate));
    assert.ok(!event.title.includes('\u2014') && !event.body.includes('\u2014'));
  });

  test('decision event names the agent, the decision and the action', () => {
    const event = decisionToNotifyEvent(SAMPLE_DECISION);
    assert.strictEqual(event.kind, 'decision');
    assert.strictEqual(event.level, 'high');
    assert.ok(event.title.includes('BLOCK'));
    assert.ok(event.title.includes('PAUSE_DEPOSITS'));
    assert.ok(event.title.includes('0x3333...3333'));
    assert.ok(event.body.includes(SAMPLE_DECISION.headline));
    assert.ok(!event.title.includes('\u2014') && !event.body.includes('\u2014'));
  });
});

describe('notify label table (user, 2 Dec 2026)', () => {
  const base = (over: Partial<Eip7702Alert>): Eip7702Alert => ({
    id: 'x',
    level: 'high',
    kind: 'tx-alert',
    eoa: '0x1E3623906579C43Ccc6d4E2975eF1f8B42c61D09',
    delegate: '0x1111111111111111111111111111111111111111',
    reason: 'r',
    txHash: null,
    blockNumber: 1,
    createdAt: new Date().toISOString(),
    ...over,
  });

  test('tx transfer in/out is ALERT with the formatted amount', () => {
    const event = alertToNotifyEvent(
      base({ kind: 'tx-alert', detail: 'transfer in · 120 USDC' }),
    );
    assert.strictEqual(event.title, 'ALERT · transfer in · 120 USDC');
  });

  test('NFT in/out is ALERT with token id and collection', () => {
    const event = alertToNotifyEvent(
      base({ kind: 'nft-transfer', detail: 'NFT #123 in · Collection X' }),
    );
    assert.strictEqual(event.title, 'ALERT · NFT #123 in · Collection X');
  });

  test('fresh approval is WARNING with the spender', () => {
    const event = alertToNotifyEvent(
      base({
        kind: 'risky-approval',
        detail: 'approval · spender 0x1111...1111',
      }),
    );
    assert.strictEqual(event.title, 'WARNING · approval · spender 0x1111...1111');
  });

  test('dangerous approval history is WARNING', () => {
    const event = alertToNotifyEvent(
      base({ kind: 'risky-approval', detail: 'live approval from history' }),
    );
    assert.strictEqual(event.title, 'WARNING · live approval from history');
  });

  test('7702 delegation is WARNING with the delegate', () => {
    const event = alertToNotifyEvent(
      base({
        kind: 'delegation',
        detail: 'delegation · delegate 0x7702...7176',
      }),
    );
    assert.strictEqual(event.title, 'WARNING · delegation · delegate 0x7702...7176');
  });

  test('known-bad approval is CRITICAL WARNING', () => {
    const event = alertToNotifyEvent(
      base({ kind: 'risky-approval', level: 'critical' }),
    );
    assert.strictEqual(event.title, 'CRITICAL WARNING · approval to known sweeper');
  });
});
