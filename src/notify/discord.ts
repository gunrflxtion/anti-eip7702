// Discord notifier: one POST to a webhook URL.
// Needs DISCORD_WEBHOOK_URL. Content is capped near 2000
// characters, which is Discord's message limit, so long reasons
// are cut short instead of rejected.
import type { Notifier, NotifyEvent } from './types.js';

type FetchFn = typeof fetch;

const MAX_CONTENT_LENGTH = 1900;

export function createDiscordNotifier(
  webhookUrl: string,
  fetchFn: FetchFn = fetch,
  timeoutMs = 5000,
): Notifier {
  return {
    name: 'discord',
    async send(event: NotifyEvent): Promise<void> {
      let content = `**${event.title}**\n${event.body}`;
      if (event.url) content += `\n${event.url}`;
      if (content.length > MAX_CONTENT_LENGTH) {
        content = content.slice(0, MAX_CONTENT_LENGTH) + '...';
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchFn(webhookUrl, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ content }),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`Discord send failed: HTTP ${response.status}`);
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
