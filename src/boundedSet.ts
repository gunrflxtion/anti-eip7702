// Bounded insertion for long-lived dedup sets. A plain Set or Map grows
// without bound in a process that runs for days; these sets only need to
// cover a recent window, so the oldest entry is evicted once the cap is
// hit. Sets and Maps iterate in insertion order, so the first key is
// always the oldest.
export const DEFAULT_BOUND = 10_000;

export function addBounded<T>(set: Set<T>, value: T, max = DEFAULT_BOUND): void {
  if (set.has(value)) return;
  if (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max = DEFAULT_BOUND): void {
  if (map.has(key)) {
    map.set(key, value);
    return;
  }
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}
