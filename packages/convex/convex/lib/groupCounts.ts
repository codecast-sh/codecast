// What a source's group counters and a group's signals follow when groups change status or go: the move a person's
// triage makes (ingest.setGroupStatus), and the removal of groups with their rows (replayIssues.clearGroups, the
// opt-out purge in lib/optOutGroups.ts), so each takes the counters down the same way.
import type { Doc } from "../_generated/dataModel";
import { patchSourceStats, type SourceStats } from "./sourceStats";

export type GroupCounts = { open: number; resolved: number; ignored: number };
type GroupStatusName = Doc<"event_groups">["status"];

/** Which count a status lands in: muted is a kind of ignored. */
export function countKey(status: GroupStatusName): keyof GroupCounts {
  return status === "resolved" ? "resolved" : status === "ignored" || status === "muted" ? "ignored" : "open";
}

/** A person's triage moved one group from one status to another: the counts follow at once, and the next recount confirms them. */
export function moveGroupCount(counts: GroupCounts, from: GroupStatusName, to: GroupStatusName): GroupCounts {
  const a = countKey(from);
  const b = countKey(to);
  if (a === b) return counts;
  return { ...counts, [a]: Math.max(0, counts[a] - 1), [b]: counts[b] + 1 };
}

/** The counters a source has after groups of these statuses were deleted: groups_open, and the per-status counts once they exist. */
export function withoutGroups(stats: SourceStats, statuses: readonly GroupStatusName[]): SourceStats {
  const open = statuses.filter((s) => s === "open").length;
  const out: SourceStats = {};
  if (open) out.groups_open = Math.max(0, (stats.groups_open ?? 0) - open);
  if (stats.group_counts) {
    const counts = { ...stats.group_counts };
    for (const s of statuses) counts[countKey(s)] = Math.max(0, counts[countKey(s)] - 1);
    out.group_counts = counts;
  }
  return out;
}

/** Takes the source's counters down for groups that were deleted. */
export async function dropGroupsFromStats(ctx: { db: any }, source: Doc<"event_sources">, statuses: readonly GroupStatusName[]): Promise<void> {
  if (!statuses.length) return;
  await patchSourceStats(ctx, source, (s) => withoutGroups(s, statuses));
}

/** The signals a group filed that no task was made from, deleted with it. A signal a task holds stays, so does one another source filed under the same subject. */
export async function deleteUntaskedSignals(ctx: { db: any }, source: Doc<"event_sources">, shortId: string): Promise<void> {
  const signalSource = `${source.provider}:${source.name}`;
  const signals: Doc<"signals">[] = await ctx.db.query("signals").withIndex("by_workspace_subject", (q: any) => q.eq("workspace", source.workspace).eq("subject", shortId)).collect();
  for (const s of signals) if (s.source === signalSource && !s.task_id) await ctx.db.delete(s._id);
}
