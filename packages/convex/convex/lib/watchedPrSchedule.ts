// A leaf the places that insert a pull_requests row import: it must not load the shepherd (entryClosure.test.ts).

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";

/** A new pull_requests row is in: if anyone's machine watched it, move them over (a scheduled mutation of its own). */
export async function scheduleTakeover(ctx: { db: any; scheduler?: any }, pr: { _id: Id<"pull_requests">; repository: string; number: number }): Promise<void> {
  const any = await ctx.db.query("watched_pull_requests").withIndex("by_repository_number", (q: any) => q.eq("repository", pr.repository).eq("number", pr.number)).first();
  if (any) await ctx.scheduler?.runAfter(0, internal.prShepherd.takeOverWatchedRows, { pr_id: pr._id });
}
