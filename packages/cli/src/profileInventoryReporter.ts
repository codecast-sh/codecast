// The heartbeat side of a machine-local profile inventory: a cached report
// recollected in the background when stale, attached to a beat when it changed
// or when the server has not been sent it for the resend floor, and marked sent
// once a beat is accepted. One shape for every client's profile report.

// Only a few small files are read, so a new profile shows up in minutes.
const REFRESH_MS = 5 * 60 * 1000;
// The liveness floor: a server upgraded after it acked a report it ignored
// gets it within the hour. An unchanged resend writes nothing there.
const RESEND_MS = 60 * 60 * 1000;

export interface InventoryReporter<T extends { hash: string }> {
  /** Recollect in the background when the cache is stale. A result rides the
   *  next heartbeat. The returned promise never rejects; only tests wait for it. */
  ensureFresh(): Promise<void>;
  /** The report to attach to this beat: a changed one, or the last one again
   *  once the server has not been sent it for the resend floor. */
  pending(): T | undefined;
  markSent(hash: string): void;
  /** Tests only: forget both the collected report and its delivery marker. */
  reset(): void;
}

export function createInventoryReporter<T extends { hash: string }>(collect: () => Promise<T>): InventoryReporter<T> {
  let cached: T | null = null;
  let lastCollectedAt = 0;
  let lastSentHash: string | null = null;
  let lastSentAt = 0;
  let inFlight: Promise<void> | null = null;
  return {
    ensureFresh() {
      if (inFlight) return inFlight;
      if (Date.now() - lastCollectedAt < REFRESH_MS) return Promise.resolve();
      inFlight = collect()
        .then((inventory) => {
          cached = inventory;
        })
        // A local read failure retries after the normal refresh interval.
        .catch(() => {})
        .finally(() => {
          lastCollectedAt = Date.now();
          inFlight = null;
        });
      return inFlight;
    },
    pending() {
      if (!cached) return undefined;
      return cached.hash !== lastSentHash || Date.now() - lastSentAt >= RESEND_MS ? cached : undefined;
    },
    markSent(hash) {
      lastSentHash = hash;
      lastSentAt = Date.now();
    },
    reset() {
      cached = null;
      lastCollectedAt = 0;
      lastSentHash = null;
      lastSentAt = 0;
      inFlight = null;
    },
  };
}
