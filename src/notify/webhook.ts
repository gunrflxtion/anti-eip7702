// Generic webhook notifier: POST the event as JSON to any URL.
// Needs WEBHOOK_URL. This is also the bridge to other services:
// point it at a small receiver that forwards to WhatsApp, email,
// Slack, or anything else that takes a JSON POST.
import type { Notifier, NotifyEvent } from './types.js';

type FetchFn = typeof fetch;

export function createWebhookNotifier(
  url: string,
  fetchFn: FetchFn = fetch,
  timeoutMs = 5000,
): Notifier {
  return {
    name: 'webhook',
    async send(event: NotifyEvent): Promise<void> {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(event),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`Webhook send failed: HTTP ${response.status}`);
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
