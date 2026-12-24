// After the model provider refused every call for a while (Anthropic out of
// credit, Dec 20 2026), sessions created in that window carry no generated
// title and the ones that settled carry no summary verdict. An active session
// heals itself on its next message batch (titleSchedule's no-subtitle
// self-heal); a quiet one never does. An older session that settled in the
// window misses its verdict too, and that verdict is the only thing that
// catches a "done" whose last words ask the person something, so nobody was
// told. This sweep asks again for every session created since `since`, then
// for every older one active since, by hand once a provider answers:
//
//   packages/convex/run.sh modelOutageBackfill:run '{"since": 1797796260000}'                  # dry run: counts
//   packages/convex/run.sh modelOutageBackfill:run '{"since": 1797796260000, "dry_run": false}' # schedules, pages itself
//
// A dry run counts one step of the walk: a page of the new sessions first, then
// a page of one person's older ones at a time. Zero counts with a `next` mean
// nothing in that step, not nothing to do: add `next`'s fields to the arguments
// for the following step, until it comes back null.
//
// Idempotent: a session with a title pass behind it (a subtitle) is skipped,
// and the settle classifier spends nothing when its verdict is current.
import { v } from "convex/values";
import { internalMutation, type MutationCtx } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";

const PAGE = 200;
/** Model calls a second this sweep schedules, kept well under the account's rate limit. */
const PER_SECOND = 4;
/** Users one pass looks through for the next one with activity in the window. */
const USERS = 100;

export function needsTitle(conv: Pick<Doc<"conversations">, "subtitle" | "title_is_custom" | "skip_title_generation" | "message_count">): boolean {
  return conv.subtitle === undefined && !conv.title_is_custom && !conv.skip_title_generation && (conv.message_count ?? 0) >= 2;
}

export function needsSettle(conv: Pick<Doc<"conversations">, "settle_verdict_at" | "updated_at" | "message_count" | "is_subagent" | "is_workflow_sub" | "inbox_adopted_at">): boolean {
  // classifySettle refuses a nested row; leaving it out here keeps it from taking a slot in the stagger.
  if ((conv.is_subagent || conv.is_workflow_sub) && !conv.inbox_adopted_at) return false;
  return (conv.message_count ?? 0) > 0 && !(conv.settle_verdict_at && conv.settle_verdict_at >= conv.updated_at);
}

/** The next user, by creation time after `after`, with a session active since `since`; `next` is where to look on when this batch holds none. */
async function nextActiveUser(ctx: MutationCtx, since: number, after: number): Promise<{ user_id: Id<"users"> | null; next: number | null }> {
  const users = await ctx.db.query("users").withIndex("by_creation_time", (q) => q.gt("_creationTime", after)).take(USERS);
  for (const user of users) {
    const active = await ctx.db
      .query("conversations")
      .withIndex("by_user_updated", (q) => q.eq("user_id", user._id).gte("updated_at", since))
      .first();
    if (active) return { user_id: user._id, next: user._creationTime };
  }
  return { user_id: null, next: users.length === USERS ? users[users.length - 1]._creationTime : null };
}

/** The arguments that take the walk on from where a pass ended. */
type Step = { active?: boolean; after_user?: number; user_id?: Id<"users">; cursor?: string | null };

export const run = internalMutation({
  args: {
    since: v.number(),
    dry_run: v.optional(v.boolean()),
    cursor: v.optional(v.union(v.string(), v.null())),
    /** Calls already scheduled by earlier pages, so the stagger continues across pages. */
    offset: v.optional(v.number()),
    /** The second walk: sessions created before `since` and active after it, one user at a time. */
    active: v.optional(v.boolean()),
    /** In that walk, the creation time of the last user reached: `user_id` when it is set. */
    after_user: v.optional(v.number()),
    /** The user `cursor` pages through, held so one becoming active mid-walk cannot take the cursor. */
    user_id: v.optional(v.id("users")),
  },
  handler: async (ctx, args): Promise<{ scanned: number; titles: number; settles: number; next: Step | null }> => {
    const dryRun = args.dry_run !== false;
    const after = args.after_user ?? 0;
    const at = !args.active ? null : args.user_id ? { user_id: args.user_id, next: after } : await nextActiveUser(ctx, args.since, after);
    const userId = at?.user_id;
    const query = ctx.db.query("conversations");
    const page = at && !userId
      ? { page: [], isDone: true, continueCursor: null }
      : await (userId
          ? query.withIndex("by_user_updated", (q) => q.eq("user_id", userId).gte("updated_at", args.since))
          : query.withIndex("by_creation_time", (q) => q.gte("_creationTime", args.since))
        ).paginate({ cursor: args.cursor ?? null, numItems: PAGE });
    let offset = args.offset ?? 0;
    let titles = 0;
    let settles = 0;
    for (const conv of page.page) {
      if (args.active && conv._creationTime >= args.since) continue; // the first walk's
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
    // Where the walk goes next: this list's next page, then the older
    // sessions' first user, then each user after that.
    const next: Step | null = !page.isDone
      ? at && userId
        ? { active: true, after_user: at.next ?? after, user_id: userId, cursor: page.continueCursor }
        : { cursor: page.continueCursor }
      : !at
        ? { active: true }
        : at.next !== null
          ? { active: true, after_user: at.next }
          : null;
    // A dry run reads one step and reports; the real run walks the window.
    if (!dryRun && next) {
      await ctx.scheduler.runAfter(0, internal.modelOutageBackfill.run, { since: args.since, dry_run: false, offset, ...next });
    }
    return { scanned: page.page.length, titles, settles, next };
  },
});
