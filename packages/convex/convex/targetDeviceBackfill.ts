// Points undelivered messages at the machine their session runs on now. A
// message kept the stamp of the machine it was queued for when its session
// moved, or when it was carried to another session, so behind a backlog the new
// machine was never offered it (lib/queueWait.ts keeps the stamp true since
// ct-119399). Idempotent: a stamped row matches and is skipped. Dry by default;
// `auto` pages on, through every status. `since` leaves older rows alone, since
// a restamped pending row is delivered. Returns counts and sessions, no text.
//   packages/convex/run.sh targetDeviceBackfill:run '{"auto":true}'
//   packages/convex/run.sh targetDeviceBackfill:run '{"dryRun":false,"auto":true}'
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation } from "./functions";
import { DELIVERABLE_LATER, targetDeviceOf } from "./lib/queueWait";

type Result = { dryRun: boolean; status: string; scanned: number; stale: number; oldest: number | null; sessions: string[]; done: boolean; cursor: string | null; next: string | null };

export const run = internalMutation({
  args: {
    dryRun: v.optional(v.boolean()),
    status: v.optional(v.union(v.literal("pending"), v.literal("held"), v.literal("injected"), v.literal("failed"))),
    cursor: v.optional(v.string()),
    numItems: v.optional(v.number()),
    since: v.optional(v.number()),
    auto: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<Result> => {
    const dryRun = args.dryRun ?? true;
    const status = args.status ?? DELIVERABLE_LATER[0];
    const numItems = args.numItems ?? 100;
    const rows = await ctx.db.query("pending_messages").withIndex("by_status", (q) => q.eq("status", status)).paginate({ cursor: args.cursor ?? null, numItems });
    const owners = new Map<string, string | null>();
    const sessions = new Set<string>();
    let stale = 0;
    let oldest: number | null = null;
    for (const row of rows.page) {
      if (args.since !== undefined && row.created_at < args.since) continue;
      const key = String(row.conversation_id);
      if (!owners.has(key)) {
        const conv = await ctx.db.get(row.conversation_id as Id<"conversations">);
        owners.set(key, conv ? targetDeviceOf(conv) : null);
      }
      const target = owners.get(key);
      if (!target || row.target_device_id === target) continue;
      stale++;
      oldest = Math.min(oldest ?? Infinity, row.created_at);
      sessions.add(key);
      if (!dryRun) await ctx.db.patch(row._id, { target_device_id: target });
    }
    const next = rows.isDone ? DELIVERABLE_LATER[DELIVERABLE_LATER.indexOf(status) + 1] ?? null : status;
    if (args.auto && next) {
      await ctx.scheduler.runAfter(0, internal.targetDeviceBackfill.run, { dryRun, numItems, since: args.since, auto: true, status: next, ...(rows.isDone ? {} : { cursor: rows.continueCursor }) });
    }
    const result = { dryRun, status, scanned: rows.page.length, stale, oldest, sessions: [...sessions], done: rows.isDone, cursor: rows.isDone ? null : rows.continueCursor, next };
    console.log(JSON.stringify({ targetDeviceBackfill: result }));
    return result;
  },
});
