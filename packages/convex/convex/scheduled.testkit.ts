// Scheduled functions a convex-test case leaves behind: they outlive its file and run against the next file's globals
// (its fetch above all), failing tests that did nothing wrong.

/** Cancel everything `t` still has scheduled and wait out what already started, with whatever that schedules in turn. */
export async function dropScheduled(t: { run: (fn: (ctx: any) => Promise<any>) => Promise<any>; finishInProgressScheduledFunctions: () => Promise<void> }): Promise<void> {
  for (let left = 1; left; ) {
    left = await t.run(async (ctx) => {
      const pending = (await ctx.db.system.query("_scheduled_functions").collect()).filter((f: any) => f.state.kind === "pending");
      for (const f of pending) await ctx.scheduler.cancel(f._id);
      return pending.length;
    });
    // One turn of the timers, so a zero-delay one that is due either starts now or finds itself canceled.
    await new Promise((r) => setTimeout(r, 0));
    await t.finishInProgressScheduledFunctions();
  }
}
