// The ask behind the "Since you looked" tile (sessionRecaps.ts holds the rest):
// the client calls it once a session has been open a few seconds with the tile
// due. It is its own module because it writes no row the client paints ahead of
// the server: the row it makes arrives through the feed (sessionRecaps.forVisit),
// and the store has nothing to draft first.

import { mutation } from "./functions";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { bumpWindow } from "./ipRateLimit";
import { RECAP_RATE } from "./lib/sessionRecap";
import { PENDING_EXPIRE_MS, RETRY_AFTER_MS, newerMessages, readerOf, recapFeatureOn, rowFor, startMessage } from "./sessionRecaps";

/** Ask for the recap of the stretch after `point`: a no-op when the caller already has one (or one is on its way), unless it is a failure old enough to try again or a note that is out of date. `empty`: nothing came after the point, so there is nothing to write. */
export const request = mutation({
  args: { conversation_id: v.id("conversations"), point: v.number() },
  handler: async (ctx, args): Promise<{ ok: true; empty?: true } | { error: string }> => {
    const reader = await readerOf(ctx, args.conversation_id);
    if (!reader) return { error: "no access" };
    if (!(await recapFeatureOn(ctx, reader.conversation))) return { error: "feature off" };
    const now = Date.now();
    if (!Number.isFinite(args.point) || args.point > now + 60_000) return { error: "bad point" };
    const start = await startMessage(ctx, args.conversation_id, args.point);
    if (!start) return { ok: true, empty: true };
    const existing = await rowFor(ctx, reader.userId, args.conversation_id, start._id);
    const retry = existing?.status === "failed" && now - (existing.generated_at ?? existing.created_at) >= RETRY_AFTER_MS;
    const stale = existing?.status === "ready" && existing.covered_at !== undefined && (await newerMessages(ctx, args.conversation_id, existing.covered_at));
    if (existing && !retry && !stale) return { ok: true };
    // Spent only when a model call is about to be scheduled, so a reopen costs no unit.
    const limited = await bumpWindow(ctx.db, `recap:${reader.userId}`, RECAP_RATE.max, RECAP_RATE.window_ms);
    if (!limited.ok) return { error: "rate limited" };
    // A note being written again keeps its bullets, mode and covered_at until `settle` writes new ones: the tile shows the old note meanwhile, and a failed call leaves it.
    const id = existing
      ? (await ctx.db.patch(existing._id, { status: "pending", point: args.point, error_code: undefined, error_detail: undefined, created_at: now, generated_at: undefined }), existing._id)
      : await ctx.db.insert("session_recaps", {
          user_id: reader.userId,
          conversation_id: args.conversation_id,
          start_message_id: start._id,
          point: args.point,
          status: "pending",
          created_at: now,
        });
    // `created_at` names this ask: a timer or an answer from an earlier ask of the same row finds another number and leaves the row alone.
    await ctx.scheduler.runAfter(0, (internal as any).sessionRecaps.generate, { id, ask: now });
    await ctx.scheduler.runAfter(PENDING_EXPIRE_MS, (internal as any).sessionRecaps.expire, { id, ask: now });
    return { ok: true };
  },
});
