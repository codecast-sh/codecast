// Which heartbeats the dead-session reaper scans
// (managedSessions.reapStaleManagedSessions).
//
// The one non-obvious bit: `last_heartbeat` is indexed and rewritten every ~45s per
// live session, and Convex keeps ~10 days of old index versions, so the OLD end of
// `by_heartbeat` is a multi-million-row tombstone graveyard. An unbounded
// `lt(cutoff)` scan timed out fetching even one row. The fix is the LOWER bound:
// gte(cutoff - WINDOW) lets the index seek straight to the recent sliver and skip
// the graveyard. That range is also disjoint from live heartbeats (which land at
// > cutoff), so the deletes never collide with heartbeat writes. Everything in range
// is dead by definition. WINDOW only needs to exceed the gap between cron runs so a
// death is always caught before it ages out — 6h gives the 10-min cron wide margin.
//
// A pass scans managed_sessions by heartbeat inside a window ending at its
// cutoff. Even the window's lower bound is not enough on its own: every live
// session's superseded beats from the last six hours sit inside it, and seeking
// past them timed the first page out on 11 of 17 passes on 2026-12-10 (15s, 0
// rows read). So a pass that reaches the end of its range records its cutoff as
// a watermark, and the next pass starts there (less REAP_OVERLAP_MS), scanning
// ten minutes of beats instead of six hours. A pass that fails leaves the
// watermark alone, so the next one covers its range too; REAP_WINDOW_MS stays
// the floor.
import type { MutationCtx } from "../functions";

const REAP_WINDOW_MS = 6 * 60 * 60 * 1000;
const REAP_OVERLAP_MS = 5 * 60 * 1000;
export const REAP_WATERMARK_KEY = "reap_managed_sessions_watermark";

// system_config is read by key equality, so patching this row every pass
// invalidates no other subscription.
async function reapWatermark(ctx: MutationCtx) {
  return ctx.db.query("system_config").withIndex("by_key", (q) => q.eq("key", REAP_WATERMARK_KEY)).first();
}

/** Where a first page of a pass with this cutoff starts scanning. */
export async function reapFrom(ctx: MutationCtx, cutoff: number): Promise<number> {
  const from = cutoff - REAP_WINDOW_MS;
  const watermark = Number((await reapWatermark(ctx))?.value);
  return Number.isFinite(watermark) ? Math.max(from, watermark - REAP_OVERLAP_MS) : from;
}

/** A pass reached the end of its range: the next one starts from its cutoff. */
export async function advanceReapWatermark(ctx: MutationCtx, cutoff: number): Promise<void> {
  const row = await reapWatermark(ctx);
  if (row && Number(row.value) >= cutoff) return;
  if (row) await ctx.db.patch(row._id, { value: String(cutoff), updated_at: Date.now() });
  else await ctx.db.insert("system_config", { key: REAP_WATERMARK_KEY, value: String(cutoff), updated_at: Date.now() });
}
