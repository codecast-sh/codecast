// One-time backfill for ct-112909: a stash of a lead used to stamp each child
// that is an inbox row of its own with a stash of its own (cleanup.ts
// cascadeHideToNestedChildren), so a lead that came back left its workers as
// separate Stashed cards. The cascade now marks them as riding the lead's
// stash (inbox_stash_ride, shared stashRideLeadOf). This turns each stamp the
// cascade wrote into that mark: a child's stash is the cascade's when its nest
// lead holds the same stash now, or recorded a stash with that exact stamp
// (conversation_events). The child rides the stash its lead holds now, which
// is a later one when the lead came back and was stashed again (the old
// cascade skipped a child it had already stamped). A stash the person made on
// the child itself carries its own stamp and stays. A second run changes nothing.
// Run it after deploy.sh:
//   packages/convex/run.sh stashRideBackfill:run '{}'                              (dry run, one page)
//   packages/convex/run.sh stashRideBackfill:run '{"dryRun":false,"auto":true}'
// Dry run by default; auto:true drains the users page by page.

import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { stashRideLeadIdOf } from "@codecast/shared/contracts";

/** The most stashed rows one run reads (each may read its lead and up to EVENT_PAGE events; siblings share one answer). */
const ROW_BUDGET = 150;
const EVENT_PAGE = 20;
/** How long after a stash its lifecycle event can have been written. */
const EVENT_SLACK_MS = 60_000;

/** The stash a child stamped `stamp` by its lead's cascade rides: the one the
 *  lead holds now, else `stamp`. Null when the lead never stashed at `stamp`. */
async function rideFor(ctx: { db: any }, leadId: string, stamp: number): Promise<number | null> {
  const lead = await ctx.db.get(leadId);
  if (!lead) return null;
  const ride = lead.inbox_stashed_at ?? stamp;
  if (lead.inbox_stashed_at === stamp) return ride;
  const events = await ctx.db
    .query("conversation_events")
    .withIndex("by_conversation_ts", (q: any) => q.eq("conversation_id", String(leadId)).gte("ts", stamp).lte("ts", stamp + EVENT_SLACK_MS))
    .take(EVENT_PAGE);
  return events.some((e: any) => e.changes?.inbox_stashed_at?.[1] === String(stamp)) ? ride : null;
}

const resumeArg = v.object({ user_id: v.id("users"), after: v.number() });

export const run = internalMutation({
  args: {
    dryRun: v.optional(v.boolean()),
    cursor: v.optional(v.union(v.string(), v.null())),
    numItems: v.optional(v.number()),
    auto: v.optional(v.boolean()),
    /** A run that stopped inside a user's stashed rows starts again at that user, after that stamp. */
    resume: v.optional(resumeArg),
  },
  handler: async (ctx, args) => {
    const dryRun = args.dryRun ?? true;
    const numItems = args.numItems ?? 20;
    const cursor = args.cursor ?? null;
    const page = await ctx.db.query("users").paginate({ cursor, numItems });
    const counts = { converted: 0, kept_own: 0, rows_read: 0, users: 0 };
    const again = (rest: Record<string, unknown>) =>
      ctx.scheduler.runAfter(0, (internal as any).stashRideBackfill.run, { dryRun, numItems, auto: true, ...rest });
    let resume = args.resume && page.page.some((u) => u._id === args.resume!.user_id) ? args.resume : undefined;
    let budget = ROW_BUDGET;
    const leadAnswers = new Map<string, Promise<number | null>>();
    const visit = async (conv: Doc<"conversations">) => {
      const stamp = conv.inbox_stashed_at!;
      const leadId = stashRideLeadIdOf(conv as any);
      const key = `${leadId}|${stamp}`;
      if (leadId && !leadAnswers.has(key)) leadAnswers.set(key, rideFor(ctx, leadId, stamp));
      const ride = leadId ? await leadAnswers.get(key) : null;
      if (ride == null) { counts.kept_own++; return; }
      counts.converted++;
      if (!dryRun) await ctx.db.patch(conv._id, { inbox_stashed_at: undefined, inbox_stash_hidden: undefined, inbox_stash_ride: ride });
    };
    for (const user of page.page) {
      if (resume && user._id !== resume.user_id) continue;
      let after = resume?.after ?? 0;
      resume = undefined;
      for (;;) {
        if (budget <= 0) {
          const at = { user_id: user._id, after };
          if (args.auto) await again({ cursor, resume: at });
          return { dryRun, ...counts, done: false, cursor, resume: at };
        }
        // Every row at one stamp is read together (a lead's cascade stamps its
        // whole group alike), so a resume past that stamp skips none of them.
        const first = await ctx.db
          .query("conversations")
          .withIndex("by_user_stashed", (q: any) => q.eq("user_id", user._id).gt("inbox_stashed_at", after))
          .first();
        if (!first) break;
        const stamp = first.inbox_stashed_at!;
        const rows: Doc<"conversations">[] = await ctx.db
          .query("conversations")
          .withIndex("by_user_stashed", (q: any) => q.eq("user_id", user._id).eq("inbox_stashed_at", stamp))
          .take(1000);
        budget -= rows.length;
        counts.rows_read += rows.length;
        for (const conv of rows) await visit(conv);
        after = stamp;
      }
      counts.users++;
    }
    if (args.auto && !page.isDone) await again({ cursor: page.continueCursor });
    return { dryRun, ...counts, done: page.isDone, cursor: page.continueCursor };
  },
});
