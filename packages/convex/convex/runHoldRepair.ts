// One-time repair for ct-110420: open problems the line found nothing to change in (readiness not_actionable) that
// still name a run that is over. A run used to keep the problem it parked, so neither ground nor the regroup read
// such a problem again however much it grew, and the quiet close dropped it on that old verdict. Each one lets go of
// its run (lib/runHold.ts) and drops its ground fields, so the next ground pass reads it as it stands now. A problem
// whose run is live or can still resume, and a trial problem, are left as they are. A released problem leaves the
// index this reads, so a second run changes nothing.
// Run it right after deploy.sh:
//   packages/convex/run.sh runHoldRepair:run                                (dry run)
//   packages/convex/run.sh runHoldRepair:run '{"dryRun":false,"auto":true}'
// goalNone does the same for one team's ready problems that serve no goal (goal none, or none named), which a park
// left holding its run while admission still took them. Admission passes them by now, so one team's lead decides
// whether that team's are read again:
//   packages/convex/run.sh runHoldRepair:goalNone '{"teamId":"<team id>"}'  (dry run)
//   packages/convex/run.sh runHoldRepair:goalNone '{"teamId":"<team id>","dryRun":false,"auto":true}'
// Each page returns the problems it released and the ones it kept; auto:true drains the rest page by page.
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { servesNoGoal } from "@codecast/shared/contracts/goalsBrief";
import { RUN_RELEASED, runHolds } from "./lib/runHold";
import { patchTask } from "./lib/taskWrite";
import { trialProjectOf } from "./lib/trialDecision";
import { UNGROUNDED } from "./lineGround";

const pageArgs = { dryRun: v.optional(v.boolean()), cursor: v.optional(v.string()), numItems: v.optional(v.number()), auto: v.optional(v.boolean()) };
type PageArgs = { dryRun?: boolean; cursor?: string; numItems?: number; auto?: boolean };

/** One page of open signal problems at `readiness`: each `takes` accepts that names a run that is over lets go of it and of its ground fields. */
async function releasePage(ctx: any, args: PageArgs, readiness: "not_actionable" | "ready", takes: (task: Doc<"tasks">) => boolean, next: { name: "run" | "goalNone"; args: Record<string, unknown> }) {
  const dryRun = args.dryRun ?? true;
  const numItems = args.numItems ?? 200;
  const now = Date.now();
  const page = await ctx.db
    .query("tasks")
    .withIndex("by_source_status_readiness", (q: any) => q.eq("source", "signal").eq("status", "open").eq("readiness", readiness))
    .paginate({ cursor: args.cursor ?? null, numItems });
  const released: string[] = [];
  const kept: string[] = [];
  for (const task of page.page as Doc<"tasks">[]) {
    if (!task.workflow_run_id || !takes(task)) continue;
    const name = task.short_id ?? String(task._id);
    if (runHolds(await ctx.db.get(task.workflow_run_id)) || (await trialProjectOf(ctx, task))) {
      kept.push(name);
      continue;
    }
    released.push(name);
    if (!dryRun) await patchTask(ctx, task, { ...RUN_RELEASED, ...UNGROUNDED, updated_at: now });
  }
  if (args.auto && !page.isDone) {
    await ctx.scheduler.runAfter(0, (internal as any).runHoldRepair[next.name], { ...next.args, dryRun, cursor: page.continueCursor, numItems, auto: true });
  }
  if (released.length) console.log(`runHoldRepair.${next.name}: ${dryRun ? "would release" : "released"} ${released.join(", ")}`);
  return { dryRun, scanned: page.page.length, released, kept, done: page.isDone, cursor: page.continueCursor };
}

export const run = internalMutation({
  args: pageArgs,
  handler: (ctx, args) => releasePage(ctx, args, "not_actionable", () => true, { name: "run", args: {} }),
});

export const goalNone = internalMutation({
  args: { teamId: v.id("teams"), ...pageArgs },
  handler: (ctx, args) =>
    releasePage(ctx, args, "ready", (task) => String(task.team_id ?? "") === String(args.teamId) && servesNoGoal(task.goal_ref), { name: "goalNone", args: { teamId: args.teamId } }),
});
