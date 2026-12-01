// Notification fan-out for both modes.
// Default channels (always on, no config): the dashboard live feed
// over SSE and the console log. Those already exist in index.ts and
// server.ts, so this module only adds the optional channels below.
//
// Optional channels, each active only when its env vars are set:
// Telegram (TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID), Discord
// (DISCORD_WEBHOOK_URL), generic webhook (WEBHOOK_URL).
// One channel failing never stops the others and never stops the
// watcher: notifyAll catches per channel and only logs the failure.
import { createTelegramNotifier } from './telegram.js';
import { createDiscordNotifier } from './discord.js';
import { createWebhookNotifier } from './webhook.js';
import type { Notifier, NotifyEvent } from './types.js';
import type { Eip7702Alert } from '../types.js';
import type { AgentDecision } from '../agents/types.js';

export type { Notifier, NotifyEvent } from './types.js';

type FetchFn = typeof fetch;

export function buildNotifiersFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchFn: FetchFn = fetch,
): Notifier[] {
  const notifiers: Notifier[] = [];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    notifiers.push(
      createTelegramNotifier(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, fetchFn),
    );
  }
  if (env.DISCORD_WEBHOOK_URL) {
    notifiers.push(createDiscordNotifier(env.DISCORD_WEBHOOK_URL, fetchFn));
  }
  if (env.WEBHOOK_URL) {
    notifiers.push(createWebhookNotifier(env.WEBHOOK_URL, fetchFn));
  }
  return notifiers;
}

// Send one event to every notifier. Each channel is tried on its
// own: a failure is logged and the rest still go out. This never
// throws, so callers can fire it without awaiting.
export async function notifyAll(
  notifiers: Notifier[],
  event: NotifyEvent,
): Promise<void> {
  for (const notifier of notifiers) {
    try {
      await notifier.send(event);
    } catch (error) {
      console.error(`[notify] ${notifier.name} failed:`, error);
    }
  }
}

function shortAddress(address: string): string {
  return address.length > 13
    ? `${address.slice(0, 6)}...${address.slice(-4)}`
    : address;
}

export function alertToNotifyEvent(alert: Eip7702Alert): NotifyEvent {
  const lines = [alert.reason, `Delegate: ${alert.delegate}`];
  if (alert.eoa) lines.push(`EOA: ${alert.eoa}`);
  if (alert.txHash) lines.push(`Tx: ${alert.txHash}`);
  return {
    kind: 'alert',
    level: alert.level,
    title: `${alert.level.toUpperCase()} EIP-7702 ${alert.kind}`,
    body: lines.join('\n'),
  };
}

export function decisionToNotifyEvent(decision: AgentDecision): NotifyEvent {
  const level =
    decision.decision === 'BLOCK'
      ? 'high'
      : decision.decision === 'WARN'
        ? 'medium'
        : 'low';
  return {
    kind: 'decision',
    level,
    title: `Agent ${shortAddress(decision.agentAddress)} decided ${decision.decision}: ${decision.action}`,
    body: [decision.headline, ...decision.reasons.slice(0, 2)].join('\n'),
  };
}
