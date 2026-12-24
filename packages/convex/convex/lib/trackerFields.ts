// A synced task's tracker fields: what is held, how a read merges into it, and the one write (issue-sync.md S14).
//
// One row per task in `task_tracker_fields`, off the task so a list row stays light. A read says, per field,
// a value, "cleared", or nothing (lib/issueProviders/trackerFieldValues); nothing keeps what is held. The
// row is written only when a value changed, so a reconcile that finds the same issue again writes nothing.
import { TRACKER_FIELD_LIMITS, trackerFieldSpecs, trackerFieldValue, type TrackerFieldValue } from "@codecast/shared/contracts/trackerFields";
import type { NormalizedFields } from "./issueProviders/trackerFieldValues";

/**
 * Bump when an adapter learns a field it did not fill before: a source whose last complete pull from the
 * start read an older version is read from the start once more (issueSync.reconcileSources), so tasks
 * synced earlier get the new field without a manual backfill.
 */
export const FIELDS_VERSION = 1;

/**
 * Where a reconcile of `source` starts reading: from just before its last sync, or from the start when no
 * complete pull from the start has read the fields of this version yet (so tasks synced before they existed fill in once).
 */
export const reconcileSince = (source: { last_synced_at?: number; fields_read?: number }, overlapMs: number): number | undefined =>
  source.last_synced_at && (source.fields_read ?? 0) >= FIELDS_VERSION ? source.last_synced_at - overlapMs : undefined;

/** The fields as `held` and `incoming` leave them: the description's order, only its keys, each value shaped and capped. */
export function mergeTrackerFields(provider: string, held: readonly TrackerFieldValue[], incoming: NormalizedFields): TrackerFieldValue[] {
  const byKey = new Map<string, TrackerFieldValue | null>();
  for (const value of held) byKey.set(value.key, value);
  for (const [key, value] of Object.entries(incoming)) byKey.set(key, value);
  const out: TrackerFieldValue[] = [];
  for (const spec of trackerFieldSpecs(provider)) {
    const value = byKey.get(spec.key);
    if (value && value.type === spec.type) {
      const clean = trackerFieldValue(spec, value);
      if (clean) out.push(clean);
    }
  }
  return out.slice(0, TRACKER_FIELD_LIMITS.fields);
}

/** A value as a string, so two lists compare whatever order the database gave each object's keys. */
const sig = (list: readonly TrackerFieldValue[]): string =>
  list.map((v) => [v.key, v.type, v.text ?? "", v.number ?? "", v.date ?? "", v.url ?? ""].join("\u0001")).join("\u0002");

/** The fields held for a task, as stored (the reader shapes them against the tracker's description); none for a task with no row. */
export async function readTrackerFields(ctx: any, taskId: string): Promise<TrackerFieldValue[]> {
  const row = await ctx.db.query("task_tracker_fields").withIndex("by_task_id", (q: any) => q.eq("task_id", taskId)).first();
  return row?.fields ?? [];
}

/**
 * Put what a read says of `taskId`'s tracker fields on its row.
 *  - `older`: the read is older than the row's newest, so it moves nothing (an event held back never
 *    overwrites a newer value, S3).
 *  - `same`: nothing changed. A read newer by the provider's own clock moves the row's time (so a
 *    late older event stays out) and nothing else; `clock: "read"` (a provider with no update time, whose
 *    time is the moment of the read) never writes for it, or every reconcile would write every row.
 *  - `written`: a value changed.
 */
export async function writeTrackerFields(
  ctx: any,
  taskId: string,
  provider: string,
  incoming: NormalizedFields | undefined,
  remoteUpdatedAt: number,
  clock: "provider" | "read",
): Promise<"none" | "older" | "same" | "written"> {
  if (!incoming || Object.keys(incoming).length === 0) return "none";
  const row = await ctx.db.query("task_tracker_fields").withIndex("by_task_id", (q: any) => q.eq("task_id", taskId)).first();
  if (row && remoteUpdatedAt < row.remote_updated_at) return "older";
  const next = mergeTrackerFields(provider, row?.fields ?? [], incoming);
  if (row && sig(next) === sig(row.fields)) {
    if (clock === "provider" && remoteUpdatedAt > row.remote_updated_at) await ctx.db.patch(row._id, { remote_updated_at: remoteUpdatedAt });
    return "same";
  }
  // A task that holds nothing and is told nothing new has no row to keep.
  if (!row && next.length === 0) return "same";
  if (row) await ctx.db.patch(row._id, { fields: next, remote_updated_at: remoteUpdatedAt });
  else await ctx.db.insert("task_tracker_fields", { task_id: taskId, fields: next, remote_updated_at: remoteUpdatedAt });
  return "written";
}

/** Delete a task's tracker fields (with the task). */
export async function deleteTrackerFields(ctx: any, taskId: string): Promise<number> {
  const rows = await ctx.db.query("task_tracker_fields").withIndex("by_task_id", (q: any) => q.eq("task_id", taskId)).collect();
  for (const row of rows) await ctx.db.delete(row._id);
  return rows.length;
}
