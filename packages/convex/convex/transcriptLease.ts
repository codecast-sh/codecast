// The transcribing client's own lease on a huddle's transcript, apart from its
// seat (lib/scribeLease, transcripts.start). Its own module so the heartbeat
// is not one more direct write on the transcripts feed.
import { v } from "convex/values";
import { getAuthUserId } from "@convex-dev/auth/server";
import { mutation } from "./functions";

/** The transcribing client is alive and has a recognizer open (scribeEngine
 *  beats every SCRIBE_BEAT_MS). Only the scribe may beat: a client whose run
 *  was adopted away is refused, and yields on getLive. */
export const scribeBeat = mutation({
  args: { transcript_id: v.id("transcripts") },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const t = await ctx.db.get(args.transcript_id);
    if (!t || String(t.started_by) !== String(userId)) throw new Error("Transcript not found");
    if (t.status !== "live") throw new Error("Transcript has ended");
    await ctx.db.patch(t._id, { scribe_beat_at: Date.now() });
  },
});
