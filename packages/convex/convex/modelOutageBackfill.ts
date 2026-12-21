// After the model provider refused every call for a while (Anthropic out of
// credit, Dec 20 2026), sessions created in that window carry no generated
// title and the ones that settled carry no summary verdict. An active session
// heals itself on its next message batch (titleSchedule's no-subtitle
// self-heal); a quiet one never does. This sweep asks again for every session
// created since `since`, by hand once a provider answers:
//
//   packages/convex/run.sh modelOutageBackfill:run '{"since": 1797796260000}'                  # dry run: counts
//   packages/convex/run.sh modelOutageBackfill:run '{"since": 1797796260000, "dry_run": false}' # schedules, pages itself
//
// Idempotent: a session with a title pass behind it (a subtitle) is skipped,
// and the settle classifier spends nothing when its verdict is current.
import { v } from "convex/values";
import { internalMutation } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";

const PAGE = 200;
/** Model calls a second this sweep schedules, kept well under the account's rate limit. */
const PER_SECOND = 4;

export function needsTitle(conv: Pick<Doc<"conversations">, "subtitle" | "title_is_custom" | "skip_title_generation" | "message_count">): boolean {
  return conv.subtitle === undefined && !conv.title_is_custom && !conv.skip_title_generation && (conv.message_count ?? 0) >= 2;
}

export function needsSettle(conv: Pick<Doc<"conversations">, "settle_verdict_at" | "updated_at" | "message_count">): boolean {
  return (conv.message_count ?? 0) > 0 && !(conv.settle_verdict_at && conv.settle_verdict_at >= conv.updated_at);
}

export const run = internalMutation({
  args: {
    since: v.number(),
    dry_run: v.optional(v.boolean()),
    cursor: v.optional(v.union(v.string(), v.null())),
    /** Calls already scheduled by earlier pages, so the stagger continues across pages. */
    offset: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<{ scanned: number; titles: number; settles: number; done: boolean }> => {
    const dryRun = args.dry_run !== false;
    const page = await ctx.db
      .query("conversations")
      .withIndex("by_creation_time", (q) => q.gte("_creationTime", args.since))
      .paginate({ cursor: args.cursor ?? null, numItems: PAGE });
    let offset = args.offset ?? 0;
    let titles = 0;
    let settles = 0;
    for (const conv of page.page) {
      const title = needsTitle(conv);
      const settle = needsSettle(conv);
      if (title) titles++;
      if (settle) settles++;
      if (dryRun) continue;
      if (title) {
        await ctx.db.patch(conv._id, { title_gen_scheduled_at: Date.now() });
        await ctx.scheduler.runAfter((offset++ / PER_SECOND) * 1000, internal.titleGeneration.generateTitle, { conversation_id: conv._id });
      }
      if (settle) await ctx.scheduler.runAfter((offset++ / PER_SECOND) * 1000, internal.idleSummary.classifySettle, { conversation_id: conv._id });
    }
    // A dry run reads one page and reports; the real run walks the window.
    if (!dryRun && !page.isDone) {
      await ctx.scheduler.runAfter(0, internal.modelOutageBackfill.run, { since: args.since, dry_run: false, cursor: page.continueCursor, offset });
    }
    return { scanned: page.page.length, titles, settles, done: page.isDone };
  },
});
