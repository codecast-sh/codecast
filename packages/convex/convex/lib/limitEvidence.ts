// Which accounts a person's stopped sessions prove full, machine by machine.
// Apart from limitMarks.ts because it reads the pool's meters, which apply the
// marks themselves.
import type { Doc, Id } from "../_generated/dataModel";
import { PoolReads, poolUsageOverlay } from "../accountPool";
import { markLimits, type LimitMarks } from "./limitMarks";

/** Marks every account the given machines' stopped sessions ran into a 5 hour
 *  limit on, and returns the marks each machine's own sessions made. */
export async function recordLimits(
  ctx: { db: any },
  userId: Id<"users">,
  machines: readonly Doc<"devices">[],
  parks: readonly Doc<"conversations">[],
  now: number,
): Promise<Map<string, LimitMarks>> {
  const out = new Map<string, LimitMarks>();
  const reads = new PoolReads(ctx);
  for (const machine of machines) {
    out.set(machine.device_id, await markLimits(ctx, machine, parks, () => {
      // The machine before this one may have marked an account this one draws.
      reads.forgetShares();
      // No spend caps: they say nothing about whose 5 hour window it is.
      return poolUsageOverlay(ctx, userId, machine.cc_accounts?.profiles ?? [], [], reads);
    }, now));
  }
  return out;
}
