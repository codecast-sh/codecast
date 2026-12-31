// When a mutation that works through a long list stops and leaves the rest to its next page: well before Convex's
// per-transaction limits (bytes and rows read, index ranges, writes), by what the transaction has used so far.

/** The share of each limit a page may use before it stops, which leaves the last step room to be an expensive one. */
const SHARE = 0.4;
/** Steps a page takes at most: a transaction also has a second of its own time. */
const STEPS_MAX = 100;

/**
 * Asked before each step: whether this page takes it. The first always goes, so every page moves on. Each failed try
 * (`tries`) halves the page, for a step that turned out to cost more than what was left for it.
 */
export function pageRoom(ctx: { meta?: { getTransactionMetrics(): Promise<object> } }, tries = 0): () => Promise<boolean> {
  let steps = 0;
  const less = 2 ** tries;
  return async () => {
    if (steps++ === 0) return true;
    if (steps > STEPS_MAX / less) return false;
    // A suite that hand-rolls its ctx has no metrics: its pages are bounded by their steps alone.
    const metrics = (await ctx.meta?.getTransactionMetrics()) ?? {};
    return Object.values(metrics as Record<string, { used: number; remaining: number }>).every((m) => m.used * less < SHARE * (m.used + m.remaining));
  };
}
