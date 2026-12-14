// Deleting what the share feed kept (callShareFeed.ts): a leaf, so the
// deletion plans and the recording delete reach it without loading a module
// that defines functions.
import type { Doc, Id } from "../_generated/dataModel";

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
