// One-off repairs of deploy rows, kept out of deploys.ts (its line pin). Each is dry by default and run by hand with
// packages/convex/run.sh after the deploy that brought it.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import { closeDeployOfStoppedRun, OPEN } from "./lib/deployRows";

/**
 * Repair (ct-107193): a deploy whose line-deploy run was stopped before cancelCore closed it (dp-4951) reads running
 * for good. Closes each open deploy whose run has ended, by the same rule a stop now applies (closeDeployOfStoppedRun),
 * one page at a time. Dry by default; `auto` pages on by itself. Run with packages/convex/run.sh.
 */
export const closeStoppedRunDeploys = internalMutation({
  args: { dryRun: v.optional(v.boolean()), cursor: v.optional(v.string()), auto: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const dry = args.dryRun !== false;
    const page = await ctx.db.query("deploys").paginate({ cursor: args.cursor ?? null, numItems: 200 });
    const closed: string[] = [];
    const now = Date.now();
    for (const d of page.page) {
      if (!OPEN.has(d.status) || !d.run_id || d.workflow_run) continue;
      const runId = ctx.db.normalizeId("workflow_runs", d.run_id);
      const run: any = runId ? await ctx.db.get(runId) : null;
      if (!run || (run.status !== "failed" && run.status !== "completed")) continue;
      const done = await closeDeployOfStoppedRun(ctx, run, run.fail_reason ?? `the run ${run.status}`, now, dry);
      if (done) closed.push(done.short_id);
    }
    if (args.auto && !page.isDone) await ctx.scheduler.runAfter(0, (internal as any).deployRepairs.closeStoppedRunDeploys, { dryRun: dry, cursor: page.continueCursor, auto: true });
    return { dryRun: dry, scanned: page.page.length, closed, isDone: page.isDone, cursor: page.continueCursor };
  },
});
