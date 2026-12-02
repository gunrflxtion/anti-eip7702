// Telegram notifier: Bot API sendMessage.
// Needs TELEGRAM_BOT_TOKEN. The chat id comes per event (the wallet
// owner's chatId from WATCH_WALLETS) or from the configured
// TELEGRAM_CHAT_ID fallback; a token alone is enough to build the
// notifier, and an event with no chat id anywhere fails loudly
// instead of sending to nowhere. No polling, no updates, just one
// POST per event. 5 second timeout; a slow or dead Telegram never
// blocks the watcher (see notifyAll).
import type { Notifier, NotifyEvent } from './types.js';

type FetchFn = typeof fetch;

export function createTelegramNotifier(
  token: string,
  chatId: string | undefined,
  fetchFn: FetchFn = fetch,
  timeoutMs = 5000,
): Notifier {
  return {
    name: 'telegram',
    async send(event: NotifyEvent): Promise<void> {
      const targetChatId = event.chatId ?? chatId;
      if (!targetChatId) {
        throw new Error(
          'Telegram send failed: no chat id (set TELEGRAM_CHAT_ID or a per-owner chatId in WATCH_WALLETS)',
        );
      }
      const text = event.url
        ? `${event.title}\n${event.body}\n${event.url}`
        : `${event.title}\n${event.body}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchFn(
          `https://api.telegram.org/bot${token}/sendMessage`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            // Per-event owner chat id wins; the configured chat id is
            // the fallback for chain-wide alerts and alerts whose
            // wallet has no owner chat id set.
            body: JSON.stringify({ chat_id: targetChatId, text }),
            signal: controller.signal,
          },
        );
        if (!response.ok) {
          throw new Error(`Telegram send failed: HTTP ${response.status}`);
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
