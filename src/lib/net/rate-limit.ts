// Politeness, per §10: no more than one request per second to the same host.
//
// A gallery's site is someone else's hosting bill. An import that fires forty
// requests in a second looks exactly like an attack to whoever is watching the
// logs, and gets us blocked long before it gets us a catalogue.
//
// In-process only, which is the honest scope of it: once ingest runs across
// several workers this has to move to a shared lock in Redis, or each worker
// will politely keep its own one-per-second while the site sees N per second.

const DEFAULT_INTERVAL_MS = 1000;

/** Host -> time the next request to it may start. */
const nextAllowedAt = new Map<string, number>();

export async function waitForTurn(host: string, intervalMs = DEFAULT_INTERVAL_MS): Promise<void> {
  if (intervalMs <= 0) return;

  const now = Date.now();
  const earliest = nextAllowedAt.get(host) ?? 0;
  // Claim the slot before awaiting, so concurrent callers queue behind each
  // other instead of all reading the same "free" timestamp and going at once.
  const start = Math.max(now, earliest);
  nextAllowedAt.set(host, start + intervalMs);

  const wait = start - now;
  if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
}

/** Test seam. */
export function resetRateLimits(): void {
  nextAllowedAt.clear();
}
