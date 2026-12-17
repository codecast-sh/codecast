// The session view log: which session each of a person's devices had open,
// and when (`cast viewed`). Web and desktop windows write it through their
// presence report (pushRouter.reportPresence); the phone app, which must not
// touch desktop presence (it holds phone pushes and feeds the team roster),
// writes it through reportView here. The write rule is lib/sessionViews.ts.
//
// The log is the person's own: the reader answers only the token's person,
// with times and session ids, never titles or text.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { internalMutation, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { VIEW_RETENTION_MS, VIEW_STALE_MS, recordView, viewEnd, type ViewCloseReason } from "./lib/sessionViews";

/** The phone app's report: the session its foregrounded session screen shows,
 *  or none once it leaves that screen (`hidden` when the app went to the
 *  background). `idle_ms` is the time since the last touch, a duration so the
 *  phone's clock cannot skew it. `ended_at` is the phone's own time of a hide:
 *  iOS can hold a background report until the app resumes, and the row should
 *  end when the app left, not when the report arrived. */
export const reportView = mutation({
  args: {
    client_id: v.string(),
    surface: v.string(),
    viewing_conversation_id: v.optional(v.id("conversations")),
    hidden: v.optional(v.boolean()),
    idle_ms: v.optional(v.number()),
    ended_at: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return;
    const now = Date.now();
    await recordView(ctx, userId, { surface: args.surface, clientId: args.client_id }, {
      viewing: args.viewing_conversation_id ?? null,
      focused: true,
      hidden: args.hidden === true,
      ...(args.idle_ms !== undefined ? { lastInputAt: now - Math.max(0, args.idle_ms) } : {}),
      ...(args.ended_at !== undefined ? { endedAt: args.ended_at } : {}),
    }, now);
  },
});

const VIEWED_PAGE_MAX = 1000;

export type ViewedRow = {
  at: number;
  until: number | null;
  closed_by: ViewCloseReason | null;
  session: string;
  conversation_id: string;
  surface: string;
};

/** One page of the person's views that began at or after `since`, oldest
 *  first. `next` is the cursor for the following page, null once read. */
export const viewedSince = query({
  args: { api_token: v.string(), since: v.number(), cursor: v.optional(v.string()), limit: v.optional(v.number()) },
  handler: async (ctx, args): Promise<{ views: ViewedRow[]; next: string | null }> => {
    const auth = await verifyApiToken(ctx, args.api_token);
    if (!auth) throw new Error("Unauthorized");
    const numItems = Math.max(1, Math.min(args.limit ?? VIEWED_PAGE_MAX, VIEWED_PAGE_MAX));
    const page = await ctx.db
      .query("session_views")
      .withIndex("by_user_since", (q) => q.eq("user_id", auth.userId).gte("since", args.since))
      .order("asc")
      .paginate({ cursor: args.cursor ?? null, numItems });
    const now = Date.now();
    const shortIds = new Map<string, string>();
    const views: ViewedRow[] = [];
    for (const row of page.page as Doc<"session_views">[]) {
      const id = String(row.conversation_id);
      if (!shortIds.has(id)) {
        const c = await ctx.db.get(row.conversation_id);
        shortIds.set(id, c?.short_id ?? id.slice(0, 7));
      }
      views.push({ at: row.since, ...viewEnd(row, now), session: shortIds.get(id)!, conversation_id: id, surface: row.surface });
    }
    return { views, next: page.isDone ? null : page.continueCursor };
  },
});

const SWEEP_BATCH = 500;

/** Close the rows of clients that stopped reporting (a closed tab, a sleeping
 *  machine, a killed app) at their last confirmation. */
export const closeStale = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const rows = await ctx.db
      .query("session_views")
      .withIndex("by_until_seen", (q) => q.eq("until", undefined).lte("seen_at", Date.now() - VIEW_STALE_MS))
      .take(SWEEP_BATCH);
    for (const row of rows) await ctx.db.patch(row._id, { until: row.seen_at, closed_by: "stale" });
    if (rows.length === SWEEP_BATCH) await ctx.scheduler.runAfter(1000, (internal as any).sessionViews.closeStale, {});
    return rows.length;
  },
});

/** Delete rows older than the log keeps. */
export const prune = internalMutation({
  args: {},
  handler: async (ctx): Promise<number> => {
    const old = await ctx.db
      .query("session_views")
      .withIndex("by_since", (q) => q.lt("since", Date.now() - VIEW_RETENTION_MS))
      .take(SWEEP_BATCH);
    for (const row of old) await ctx.db.delete(row._id);
    if (old.length === SWEEP_BATCH) await ctx.scheduler.runAfter(1000, (internal as any).sessionViews.prune, {});
    return old.length;
  },
});
