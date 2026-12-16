// Deleting what the share feed kept (callShareFeed.ts): a leaf, so the
// deletion plans and the recording delete reach it without loading a module
// that defines functions.
import type { Doc, Id } from "../_generated/dataModel";
import type { ShareEvent } from "./shareFrames";

/** The most screen events one delivery run reads. */
export const SCREEN_EVENTS_READ = 40;

/** Screen events no fed agent of this call has had yet, oldest first: from
 *  the oldest watermark among the routes the share feed set one on. Bounded:
 *  an agent that has been away gets the newest, and a delivery carries only
 *  the newest few pictures anyway (eventsForDelivery). */
export async function unsentScreenEvents(ctx: any, t: Pick<Doc<"transcripts">, "_id" | "routes">): Promise<ShareEvent[]> {
  const marks = t.routes.map((r) => r.frames_at).filter((n): n is number => typeof n === "number");
  if (!marks.length) return [];
  const rows: Doc<"call_share_frames">[] = await ctx.db
    .query("call_share_frames")
    .withIndex("by_transcript_at", (q: any) => q.eq("transcript_id", t._id).gt("at", Math.min(...marks)))
    .order("desc")
    .take(SCREEN_EVENTS_READ);
  return rows.reverse().map((e) => ({
    at: e.at,
    kind: e.kind,
    names: e.names,
    ...(e.reason ? { reason: e.reason } : {}),
    ...(e.storage_id ? { storage_id: String(e.storage_id) } : {}),
  }));
}

/** Delete screen events and their pictures: every one of a call, or those
 *  taken from one recording run. The loop's row goes with the call. */
export async function deleteShareFrames(ctx: any, by: { transcriptId: Id<"transcripts"> } | { runId: Id<"call_recordings"> }): Promise<number> {
  const rows: Doc<"call_share_frames">[] =
    "runId" in by
      ? await ctx.db.query("call_share_frames").withIndex("by_run", (q: any) => q.eq("run_id", by.runId)).collect()
      : await ctx.db.query("call_share_frames").withIndex("by_transcript_at", (q: any) => q.eq("transcript_id", by.transcriptId)).collect();
  for (const r of rows) {
    if (r.storage_id) await ctx.storage.delete(r.storage_id).catch(() => {});
    await ctx.db.delete(r._id);
  }
  if ("transcriptId" in by) {
    const feeds: Doc<"call_share_feeds">[] = await ctx.db.query("call_share_feeds").withIndex("by_transcript", (q: any) => q.eq("transcript_id", by.transcriptId)).collect();
    for (const f of feeds) await ctx.db.delete(f._id);
  }
  return rows.length;
}
