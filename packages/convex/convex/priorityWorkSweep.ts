// The sweep that brings every open priority in line with its work path
// (lib/priorityLinks settleStatus). A task write settles the priorities that
// link it as it happens; a session's own moves (it starts working, declares
// done, is killed) reach its priority only here. Pages through active, then
// evaluating priorities, then those done in the last REOPEN_DAYS (a session
// working on one again reopens it), a few to a mutation, since each settle
// reads its newest mapped sessions.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";
import { settleStatus } from "./lib/priorityLinks";
import { prioritiesOn } from "./lib/priorityPassSchedule";

/** Priorities one sweep mutation settles. */
const PAGE = 4;
const STATUSES = ["active", "evaluating", "done"] as const;
/** A done priority this recent is swept for work started on it again; an older one reopens only through a task write. */
export const REOPEN_DAYS = 14;

export const sweep = internalMutation({
  args: {
    status: v.optional(v.union(v.literal("active"), v.literal("evaluating"), v.literal("done"))),
    cursor: v.optional(v.union(v.string(), v.null())),
    // The done leg's window, fixed for the whole leg: a cursor holds only for the range it was made on.
    since: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const status = args.status ?? "active";
    const since = args.since ?? Date.now() - REOPEN_DAYS * 86_400_000;
    const page = await ctx.db.query("priorities").withIndex("by_status", (q: any) => (status === "done" ? q.eq("status", status).gt("done_at", since) : q.eq("status", status))).paginate({ numItems: PAGE, cursor: args.cursor ?? null });
    let settled = 0;
    for (const p of page.page) {
      if (!(await prioritiesOn(ctx, p.workspace))) continue;
      await settleStatus(ctx, p._id);
      settled++;
    }
    const following = STATUSES[STATUSES.indexOf(status) + 1];
    const next = !page.isDone ? { status, cursor: page.continueCursor, ...(status === "done" ? { since } : {}) } : following ? { status: following, cursor: null } : null;
    if (next) await ctx.scheduler.runAfter(0, (internal as any).priorityWorkSweep.sweep, next);
    return { settled, next };
  },
});

/** One priority's settle, scheduled by a write that touches many (lib/priorityLinks settleLater). */
export const settleOne = internalMutation({
  args: { id: v.id("priorities") },
  handler: async (ctx, args) => settleStatus(ctx, args.id),
});
