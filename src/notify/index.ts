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

// Severity order for the minimum-level filter. Unknown levels rank 0,
// so they are dropped as soon as any minimum above 'low' is set.
const LEVEL_RANK: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

export interface NotifyOptions {
  // Events below this level are not sent. Default 'low' sends
  // everything, which is the current behavior.
  minLevel?: string;
  // Repeat events with the same key inside this window are skipped.
  // Default 0 disables the cooldown. CRITICAL events always bypass it.
  cooldownMs?: number;
}

export function buildNotifyOptionsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): NotifyOptions {
  return {
    minLevel: (env.NOTIFY_MIN_LEVEL ?? 'low').toLowerCase(),
    cooldownMs: Number(env.NOTIFY_COOLDOWN_MS ?? 0) || 0,
  };
}

// Last sent timestamp per event key, for the cooldown. Tests reset it
// with clearNotifyCooldown().
const lastSentByKey = new Map<string, number>();

export function clearNotifyCooldown(): void {
  lastSentByKey.clear();
}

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
// The minimum-level filter applies before any channel is tried. The
// per-key cooldown suppresses repeats only after a successful
// delivery: a failed send must not arm it.
export async function notifyAll(
  notifiers: Notifier[],
  event: NotifyEvent,
  options: NotifyOptions = {},
): Promise<void> {
  const level = event.level.toLowerCase();
  const rank = LEVEL_RANK[level] ?? 0;
  const minRank = LEVEL_RANK[(options.minLevel ?? 'low').toLowerCase()] ?? 1;
  if (rank < minRank) return;

  const cooldownMs = options.cooldownMs ?? 0;
  const now = Date.now();
  if (cooldownMs > 0 && event.key && level !== 'critical') {
    // Drop entries older than the window, so the map cannot grow
    // without bound over a long run with many distinct delegates.
    for (const [key, sentAt] of lastSentByKey) {
      if (now - sentAt >= cooldownMs) lastSentByKey.delete(key);
    }
    const last = lastSentByKey.get(event.key);
    if (last !== undefined && now - last < cooldownMs) return;
  }

  let delivered = false;
  for (const notifier of notifiers) {
    try {
      await notifier.send(event);
      delivered = true;
    } catch (error) {
      console.error(`[notify] ${notifier.name} failed:`, error);
    }
  }

  // Record the timestamp only after at least one channel actually
  // delivered. A failed send leaves the key unrecorded, so the next
  // identical event still gets its chance.
  if (cooldownMs > 0 && event.key && level !== 'critical' && delivered) {
    lastSentByKey.set(event.key, Date.now());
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
    // One key per delegate: repeat alerts about the same delegate
    // inside the cooldown window send only once.
    key: `alert:${alert.delegate.toLowerCase()}`,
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
    // One key per agent and decision: repeat decisions by the same
    // agent inside the cooldown window send only once.
    key: `decision:${decision.agentAddress.toLowerCase()}:${decision.decision}`,
  };
}
