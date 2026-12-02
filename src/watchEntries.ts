// Locked-wallet entries: one locked wallet can carry an owner name and
// a per-owner Telegram chat id, so alerts go to the wallet's owner.
// Format: WATCH_WALLETS=addr[:owner[:chatId]], comma separated.
// A plain address stays valid (owner/chatId empty) for backward
// compatibility with the earlier address-only format.
import { getAddress } from 'viem';

export interface WatchEntry {
  /** Checksummed wallet address. */
  address: string;
  /** Owner display name, for example 'alice'. */
  owner?: string;
  /** Telegram chat id for this owner. Empty means: fall back to the
   *  global TELEGRAM_CHAT_ID, then to dashboard-only. */
  chatId?: string;
}

export function parseWatchEntries(raw: string | undefined): WatchEntry[] {
  if (!raw) return [];
  const out: WatchEntry[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [addr, owner, chatId] = trimmed.split(':').map((s) => s.trim());
    let address: string;
    try {
      address = getAddress(addr);
    } catch {
      continue; // skip invalid entries, keep the rest
    }
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const entry: WatchEntry = { address };
    if (owner) entry.owner = owner;
    if (chatId) entry.chatId = chatId;
    out.push(entry);
  }
  return out;
}

/** The wallet addresses of the entries, for the log-topic filters. */
export function entryAddresses(entries: WatchEntry[]): string[] {
  return entries.map((e) => e.address);
}

export function findWatchEntry(
  entries: WatchEntry[],
  address: string,
): WatchEntry | undefined {
  const key = address.toLowerCase();
  return entries.find((e) => e.address.toLowerCase() === key);
}
