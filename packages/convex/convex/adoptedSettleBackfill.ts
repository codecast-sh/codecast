// Gives a settle verdict to the workers a lead's close adopted before the
// settle check ran on adopted workers (ct-113549). Such a worker stands as its
// own card; with no pin and no verdict it filed under Needs You, and since it
// had already settled (often hibernated since) no later status change would
// schedule the check. For each adopted worker with no current verdict, no pin
// that still speaks and nothing it holds (shared stillHolds), this schedules
// the classifier, which writes the verdict. Idempotent: a written verdict is
// current, so a second run skips the row. Dry by default; `auto` pages on.
//   packages/convex/run.sh adoptedSettleBackfill:run '{"auto":true}'
//   packages/convex/run.sh adoptedSettleBackfill:run '{"dryRun":false,"auto":true}'
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";
import { isClosedSession, isSettleVerdictCurrent } from "@codecast/shared/contracts";
import { stillHolds } from "@codecast/shared/contracts/closeCascade";
import { rowPinStale } from "@codecast/shared/contracts/inboxPlacement";
import { holdFactsOnServer } from "./lib/closeAside";

// Spread the classifier calls out rather than fire a page of them at once.
const STAGGER_MS = 2_000;

/** An adopted worker the settle check never judged, and that waits on nothing. */
export async function needsAdoptedSettle(ctx: { db: any }, conv: any, now: number): Promise<boolean> {
  if (!conv.inbox_adopted_at || !(conv.is_subagent || conv.is_workflow_sub)) return false;
  if (!conv.message_count || conv.inbox_killed_at || isClosedSession(conv)) return false;
  if (isSettleVerdictCurrent(conv)) return false;
  if (conv.thread_state_status && !rowPinStale(conv)) return false;
  return !stillHolds(await holdFactsOnServer(ctx, conv, now));
}

export const run = internalMutation({
  args: {
    dryRun: v.optional(v.boolean()),
    cursor: v.optional(v.string()),
    numItems: v.optional(v.number()),
    auto: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 50;
    const now = Date.now();
    const users = await ctx.db.query("users").paginate({ cursor: args.cursor ?? null, numItems });
    let adopted = 0;
    const scheduled: string[] = [];
    for (const user of users.page) {
      const rows = await ctx.db.query("conversations")
        .withIndex("by_user_adopted", (q: any) => q.eq("user_id", user._id).gt("inbox_adopted_at", 0))
        .collect();
      adopted += rows.length;
      for (const conv of rows) {
        if (!(await needsAdoptedSettle(ctx, conv, now))) continue;
        if (!dryRun) await ctx.scheduler.runAfter(scheduled.length * STAGGER_MS, internal.idleSummary.generateIdleSummary, { conversation_id: conv._id });
        scheduled.push(String(conv._id));
      }
    }
    if (args.auto && !users.isDone) await ctx.scheduler.runAfter(0, internal.adoptedSettleBackfill.run, { dryRun, numItems, cursor: users.continueCursor, auto: true });
    const result = { dryRun, users: users.page.length, adopted, scheduled: scheduled.length, ids: scheduled, done: users.isDone, cursor: users.continueCursor };
    console.log(JSON.stringify({ adoptedSettleBackfill: result }));
    return result;
  },
});
