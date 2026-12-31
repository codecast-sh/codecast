// Which task mirrors a tracker's issue (docs/architecture/issue-sync.md S3).

import type { Doc, Id } from "../_generated/dataModel";

type IssueSource = { _id: Id<"issue_sync_sources">; workspace: string };

/**
 * The task a source's issue lands on, or null when it needs one of its own.
 *
 * An issue id is only as unique as the tracker that issued it, and a workspace
 * may connect a tracker it hosts itself. So an id finds a task only where the
 * source belongs: the task it already holds, a task in its workspace, or one
 * held by another source of the same workspace (a task moved between boards,
 * or one that became its owner's alone after it was imported).
 */
export async function taskForIssue(ctx: { db: any }, source: IssueSource, provider: string, id: string): Promise<Doc<"tasks"> | null> {
  if (!id) return null;
  const rows: Doc<"tasks">[] = await ctx.db
    .query("tasks")
    .withIndex("by_external", (q: any) => q.eq("external.provider", provider).eq("external.id", id))
    .collect();
  const own = rows.find((t) => String(t.external?.source_id ?? "") === String(source._id))
    ?? rows.find((t) => t.workspace === source.workspace);
  if (own) return own;
  for (const task of rows) {
    const holder = task.external?.source_id ? await ctx.db.get(task.external.source_id) : null;
    if (holder && holder.workspace === source.workspace) return task;
  }
  return null;
}
