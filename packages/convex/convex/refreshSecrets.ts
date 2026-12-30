// The rows behind lib/refreshSecrets.ts: forgetting an ended session's, and
// counting who still holds a refresh token from before, which is what the day
// they are refused is chosen by (docs/architecture/vault.md "Signing people in").
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { internalMutation, internalQuery } from "./functions";

const FORGET_BATCH = 500;

/** Delete the secrets of a session that is gone, a batch at a time. */
export const forget = internalMutation({
  args: { session_id: v.id("authSessions") },
  handler: async (ctx, args): Promise<void> => {
    if (await ctx.db.get(args.session_id)) return;
    const rows = await ctx.db.query("refresh_secrets").withIndex("by_session", (q) => q.eq("session_id", args.session_id)).take(FORGET_BATCH);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === FORGET_BATCH) await ctx.scheduler.runAfter(0, internal.refreshSecrets.forget, args);
  },
});

type Counts = {
  old: number;
  old_seen_7_days: number;
  old_seen_30_days: number;
  old_seen_90_days: number;
  given: number;
  moved: number;
};
const none = (): Counts => ({ old: 0, old_seen_7_days: 0, old_seen_30_days: 0, old_seen_90_days: 0, given: 0, moved: 0 });
const DAY = 24 * 60 * 60_000;

export const countPage = internalQuery({
  args: { cursor: v.union(v.string(), v.null()), now: v.number() },
  handler: async (ctx, args): Promise<{ counts: Counts; cursor: string | null }> => {
    const page = await ctx.db.query("authSessions").paginate({ cursor: args.cursor, numItems: 200 });
    const counts = none();
    for (const session of page.page) {
      const last = await ctx.db.query("authRefreshTokens").withIndex("sessionId", (q) => q.eq("sessionId", session._id)).order("desc").first();
      if (session.expirationTime < args.now || !last || last.expirationTime < args.now) continue;
      const latest = await ctx.db.query("refresh_secrets").withIndex("by_session", (q) => q.eq("session_id", session._id)).order("desc").first();
      if (latest) {
        // Descending on used_at: a used one comes before those that never were.
        counts[latest.used_at ? "moved" : "given"]++;
        continue;
      }
      counts.old++;
      const days = (args.now - last._creationTime) / DAY;
      if (days <= 7) counts.old_seen_7_days++;
      if (days <= 30) counts.old_seen_30_days++;
      if (days <= 90) counts.old_seen_90_days++;
    }
    return { counts, cursor: page.isDone ? null : page.continueCursor };
  },
});

/**
 * How many sessions would sign in again if refresh tokens from before were
 * refused now (`old`), and how many of them were last seen in the last 7, 30
 * and 90 days. `given`: sessions handed a new token that have not used it, which
 * still take an old one. `moved`: sessions that take no old one. Numbers only.
 */
export const countOld = internalAction({
  args: {},
  handler: async (ctx): Promise<Counts> => {
    const total = none();
    const now = Date.now();
    let cursor: string | null = null;
    do {
      const page: { counts: Counts; cursor: string | null } = await ctx.runQuery(internal.refreshSecrets.countPage, { cursor, now });
      for (const k of Object.keys(total) as (keyof Counts)[]) total[k] += page.counts[k];
      cursor = page.cursor;
    } while (cursor !== null);
    return total;
  },
});
