// A person sets an open decision aside until a time, or wakes it (null): the snoozeDecision side effect. The snooze
// is theirs alone: it sits on their queue row (decision_inbox.snoozed_until), takes the decision out of their queue,
// count, bell and digest (lib/decisionRing snoozedNow, queueRowWaits), and leaves it waiting for everyone else.
// wakeSnoozed clears it at its time; readers also compare it with now, so a late wake never hides it.
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { findDecision } from "./lib/decisionAccess";
import { settleDecisionWaiting } from "./lib/decisionRing";

type Ctx = { db: any; scheduler?: any };

export async function snoozeCore(ctx: Ctx, userId: Id<"users">, decisionId: string, until: number | null): Promise<{ snoozed_until: number | null } | { error: string }> {
  const row = await findDecision(ctx, decisionId);
  if (!row) return { error: "Decision not found" };
  const queued = (await ctx.db.query("decision_inbox").withIndex("by_decision", (q: any) => q.eq("decision_id", row._id)).collect())
    .find((r: Doc<"decision_inbox">) => String(r.user_id) === String(userId) && r.status === "pending");
  if (!queued || row.status !== "pending") return { error: "Only an open decision in your queue can be snoozed" };
  if (until === null || until <= Date.now()) {
    await ctx.db.patch(queued._id, { snoozed_until: undefined });
    return { snoozed_until: null };
  }
  await ctx.db.patch(queued._id, { snoozed_until: until });
  await ctx.scheduler.runAt(until, internal.decisionSnooze.wakeSnoozed, { inbox_id: queued._id, until });
  // The bell stops saying it waits on them; a staged push or text re-checks the snooze before it goes.
  await settleDecisionWaiting(ctx, row.conversation_id, [userId]);
  return { snoozed_until: until };
}

/** A snooze's end: clears the row's snooze if it is still the one that was set (a later snooze schedules its own). */
export const wakeSnoozed = internalMutation({
  args: { inbox_id: v.id("decision_inbox"), until: v.number() },
  handler: async (ctx, args) => {
    const row = await ctx.db.get(args.inbox_id);
    if (row && row.snoozed_until === args.until) await ctx.db.patch(row._id, { snoozed_until: undefined });
  },
});
