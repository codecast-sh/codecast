// convex-test runs a scheduled job on a real timer, in the one transaction the
// whole test shares: a job still going when a test moves on writes into the next
// call, or takes that call's writes down with it.
import type { convexTest } from "convex-test";

/** Every scheduled run that is due has finished, and those it started. `within`: also those due in the next so many
 *  milliseconds, for a call one of them must not land in the middle of. */
export async function quiet(t: ReturnType<typeof convexTest>, within = 0) {
  for (let i = 0; i < 1000; i++) {
    await t.finishInProgressScheduledFunctions();
    const runs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    if (!runs.some((f) => f.state.kind === "inProgress" || (f.state.kind === "pending" && f.scheduledTime <= Date.now() + within))) return;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error("never quiet");
}
