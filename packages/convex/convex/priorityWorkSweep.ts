// The sweep that brings every open priority in line with its work path
// (lib/priorityLinks settleStatus). A task write settles the priorities that
// link it as it happens; a session's own moves (it starts working, declares
// done, is killed) reach its priority only here. Pages through active, then
// evaluating priorities, a few to a mutation, since each settle reads its
// newest mapped sessions.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";
import { settleStatus } from "./lib/priorityLinks";
import { prioritiesOn } from "./lib/priorityPassSchedule";

/** Priorities one sweep mutation settles. */
const PAGE = 4;
const STATUSES = ["active", "evaluating"] as const;

export const sweep = internalMutation({
  args: { status: v.optional(v.union(v.literal("active"), v.literal("evaluating"))), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, args) => {
    const status = args.status ?? "active";
    const page = await ctx.db.query("priorities").withIndex("by_status", (q: any) => q.eq("status", status)).paginate({ numItems: PAGE, cursor: args.cursor ?? null });
    let settled = 0;
    for (const p of page.page) {
      if (!(await prioritiesOn(ctx, p.workspace))) continue;
      await settleStatus(ctx, p._id);
      settled++;
    }
    const next = !page.isDone ? { status, cursor: page.continueCursor } : STATUSES[STATUSES.indexOf(status) + 1] ? { status: STATUSES[STATUSES.indexOf(status) + 1], cursor: null } : null;
    if (next) await ctx.scheduler.runAfter(0, (internal as any).priorityWorkSweep.sweep, next);
    return { settled, next };
  },
});
