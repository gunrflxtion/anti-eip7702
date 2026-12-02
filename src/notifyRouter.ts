// Per-owner notify routing: an alert about a locked wallet goes to
// that wallet owner's Telegram chat id when one is set in
// WATCH_WALLETS (addr:owner:chatId). Otherwise it falls back to the
// global TELEGRAM_CHAT_ID, and when that is empty too, to dashboard
// only (null: no chat to send to). Chain-wide alerts with no locked
// wallet (eoa null) always use the global chat id.
import type { Eip7702Alert } from './types.js';
import type { NotifyEvent } from './notify/types.js';
import { findWatchEntry, type WatchEntry } from './watchEntries.js';

/** Resolve the Telegram chat id for one alert. Owner chat id wins,
 *  then the global fallback, then null (dashboard only). */
export function resolveChatId(
  entries: WatchEntry[],
  alert: Eip7702Alert,
  fallbackChatId: string | undefined,
): string | null {
  if (alert.eoa) {
    const entry = findWatchEntry(entries, alert.eoa);
    if (entry?.chatId) return entry.chatId;
  }
  return fallbackChatId ?? null;
}

/** Attach the resolved chat id to a notify event, so the Telegram
 *  notifier sends it to the wallet's owner instead of the global chat. */
export function routeNotifyEvent(
  event: NotifyEvent,
  entries: WatchEntry[],
  alert: Eip7702Alert,
  fallbackChatId: string | undefined,
): NotifyEvent {
  const chatId = resolveChatId(entries, alert, fallbackChatId);
  return chatId ? { ...event, chatId } : event;
}
