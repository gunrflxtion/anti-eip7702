// Notification types: one small event shape shared by every channel.
// A notifier is a single destination (Telegram, Discord, a generic
// webhook). Channels never decide anything; they only deliver what
// the engine or an agent already decided.
export interface NotifyEvent {
  kind: 'alert' | 'decision';
  level: string;
  title: string;
  body: string;
  url?: string;
  // Stable key for the cooldown: repeat events about the same delegate
  // (or the same agent decision) share one key. Events without a key
  // are never deduplicated.
  key?: string;
}

export interface Notifier {
  name: string;
  send(event: NotifyEvent): Promise<void>;
}
