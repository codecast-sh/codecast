// What a purged recording leaves behind in the learning loop (moments.ts, momentsSchema.ts): the moment its save
// opened (kind "replay", subject the recording's short id), the judges' runs on it, the agent reviews queued for it
// and the bodies kept in the replays bucket. All of it was made from that one recording, so it goes with the
// recording (lib/optOutPurge.ts purgeReplays). What stays: the signals a live judge filed, which grouping has placed
// among other people's findings (findingGroups.ts), and so cannot be told apart from theirs.
import type { Doc, Id } from "../_generated/dataModel";
import { rowText } from "./momentText";
import { deleteHeldObjects } from "./replayWrites";

type Ctx = { db: any; scheduler: any };
/** Moments one recording can have: its events coalesce by (kind, subject), so more than one means it was extracted and reopened. */
const MOMENTS_PER_REPLAY = 20;

/** Deletes the moments of one recording with their runs, reviews and stored bodies. Answers how many rows it deleted. */
export async function purgeReplayMoments(ctx: Ctx, sourceId: Id<"event_sources">, shortId: string): Promise<number> {
  const moments: Doc<"moments">[] = await ctx.db
    .query("moments")
    .withIndex("by_source_kind_subject_status", (q: any) => q.eq("source_id", sourceId).eq("kind", "replay").eq("subject", shortId))
    .take(MOMENTS_PER_REPLAY);
  const keys: (string | undefined)[] = [];
  let rows = 0;
  let left = 0;
  const take = (row: Parameters<typeof rowText>[0]) => {
    const text = rowText(row);
    keys.push(...text.keys);
    left += text.left;
  };
  for (const m of moments) {
    for (const run of await ctx.db.query("judge_runs").withIndex("by_moment", (q: any) => q.eq("moment_id", m._id)).collect()) {
      await ctx.db.delete(run._id);
      rows++;
    }
    for (const review of await ctx.db.query("agent_reviews").withIndex("by_moment", (q: any) => q.eq("moment_id", m._id)).collect()) {
      take(review);
      await ctx.db.delete(review._id);
      rows++;
    }
    take(m);
    await ctx.db.delete(m._id);
    rows++;
  }
  await deleteHeldObjects(ctx, keys);
  if (left) console.warn(`moments of ${sourceId}/${shortId}: ${left} replaced copies stay stored while records are kept`);
  return rows;
}
