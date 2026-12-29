// The client's half of the session overview (sessionNarratives.ts holds the
// rest). Its own module, like sessionRecapAsk, because the client paints
// nothing ahead of it: the overview arrives through the feed.
import { v } from "convex/values";
import { mutation } from "./functions";
import { bumpWindow } from "./ipRateLimit";
import { readNarrativeRow } from "./lib/sessionNarrativeTrigger";
import { narrativeReader, writeWhenDue } from "./sessionNarratives";

/** Writes one person's looking may start in an hour; turns ending in sessions they read are not counted. */
export const NARRATIVE_RATE = { max: 60, window_ms: 60 * 60_000 };
/** Looks closer together than this leave the row alone, so open panels do not rewrite it. */
const VIEW_STAMP_MS = 60_000;

/** Someone has the session open beside its overview: remember it, and write the overview when it is due. */
export const touch = mutation({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<{ ok: boolean }> => {
    const reader = await narrativeReader(ctx, args.conversation_id);
    if (!reader) return { ok: false };
    const now = Date.now();
    const found = await readNarrativeRow(ctx, args.conversation_id);
    if (found && now - found.viewed_at > VIEW_STAMP_MS) await ctx.db.patch(found._id, { viewed_at: now });
    // A new row starts settled with nothing written, which is what makes it due.
    const row = found ?? (await ctx.db.get(await ctx.db.insert("session_narratives", { conversation_id: args.conversation_id, status: "ready", asked_at: 0, viewed_at: now })))!;
    await writeWhenDue(ctx, reader.conversation, row, async () => (await bumpWindow(ctx.db, `overview:${reader.userId}`, NARRATIVE_RATE.max, NARRATIVE_RATE.window_ms)).ok);
    return { ok: true };
  },
});
