// Which accounts a person's stopped sessions prove full, machine by machine.
// Apart from limitMarks.ts because it reads the pool's meters, which apply the
// marks themselves.
import type { Doc, Id } from "../_generated/dataModel";
import { PoolReads, poolUsageOverlay } from "../accountPool";
import { markLimits } from "./limitMarks";

/** Marks every account the given machines' stopped sessions ran into a 5 hour
 *  limit on. Meters read after this (poolUsageOverlay) carry the marks. */
export async function recordLimits(
  ctx: { db: any },
  userId: Id<"users">,
  machines: readonly Doc<"devices">[],
  parks: readonly Doc<"conversations">[],
  now: number,
): Promise<void> {
  // Without the marks already kept: an account marked for one machine would
  // answer for every other account whose window resets at the same time.
  const reads = new PoolReads(ctx, false);
  for (const machine of machines) {
    await markLimits(ctx, machine, parks, () =>
      // No spend caps: they say nothing about whose 5 hour window it is.
      poolUsageOverlay(ctx, userId, machine.cc_accounts?.profiles ?? [], [], reads), now);
  }
}
