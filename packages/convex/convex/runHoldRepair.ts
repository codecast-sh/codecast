// One-time repair for ct-110420: open problems the line found nothing to change in (readiness not_actionable) that
// still name a run that is over. A run used to keep the problem it parked, so neither ground nor the regroup read
// such a problem again however much it grew, and the quiet close dropped it on that old verdict. Each one lets go of
// its run (lib/runHold.ts) and drops its ground fields, so the next ground pass reads it as it stands now. A problem
// whose run is live or can still resume, and a trial problem, are left as they are. A released problem leaves the
// index this reads, so a second run changes nothing.
// Run it right after deploy.sh:
//   packages/convex/run.sh runHoldRepair:run                                (dry run)
//   packages/convex/run.sh runHoldRepair:run '{"dryRun":false,"auto":true}'
// Each page returns the problems it released and the ones it kept; auto:true drains the rest page by page.
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { RUN_RELEASED, runHolds } from "./lib/runHold";
import { patchTask } from "./lib/taskWrite";
import { trialProjectOf } from "./lib/trialDecision";
import { UNGROUNDED } from "./lineGround";

export const run = internalMutation({
  args: { dryRun: v.optional(v.boolean()), cursor: v.optional(v.string()), numItems: v.optional(v.number()), auto: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 200;
    const now = Date.now();
    const page = await ctx.db
      .query("tasks")
      .withIndex("by_source_status_readiness", (q) => q.eq("source", "signal").eq("status", "open").eq("readiness", "not_actionable"))
      .paginate({ cursor: args.cursor ?? null, numItems });
    const released: string[] = [];
    const kept: string[] = [];
    for (const task of page.page as Doc<"tasks">[]) {
      if (!task.workflow_run_id) continue;
      const name = task.short_id ?? String(task._id);
      if (runHolds(await ctx.db.get(task.workflow_run_id)) || (await trialProjectOf(ctx, task))) {
        kept.push(name);
        continue;
      }
      released.push(name);
      if (!dryRun) await patchTask(ctx, task, { ...RUN_RELEASED, ...UNGROUNDED, updated_at: now });
    }
    if (args.auto && !page.isDone) {
      await ctx.scheduler.runAfter(0, (internal as any).runHoldRepair.run, { dryRun, cursor: page.continueCursor, numItems, auto: true });
    }
    if (released.length) console.log(`runHoldRepair: ${dryRun ? "would release" : "released"} ${released.join(", ")}`);
    return { dryRun, scanned: page.page.length, released, kept, done: page.isDone, cursor: page.continueCursor };
  },
});
