// A synced task's tracker fields: what is held, how a read merges into it, and the one write (issue-sync.md S14).
//
// One row per task in `task_tracker_fields`, off the task so a list row stays light. A read says, per field,
// a value, "cleared", or nothing (lib/issueProviders/trackerFieldValues); nothing keeps what is held. The row
// is written only when a value changed or its time moved, so a reconcile that finds the same issue again writes nothing.
import { TRACKER_FIELD_LIMITS, trackerFieldSpecs, trackerFieldValue, type TrackerFieldValue } from "@codecast/shared/contracts/trackerFields";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { scrubEndpoint } from "./issueEndpoint";
import { adapterFor } from "./issueProviders";
import type { NormalizedFields } from "./issueProviders/trackerFieldValues";
import type { ProviderConn, PullResume } from "./issueProviders/types";
import { taskForIssue } from "./issueTasks";

/**
 * Bump when an adapter learns a field it did not fill before: every source is then read once more for its fields
 * alone (`readFieldsPages`), so tasks synced earlier get the new field without a manual backfill.
 */
export const FIELDS_VERSION = 1;

/** Whether the tasks of `source` still miss fields of this version. One never synced gets them with its import. */
export const missesFields = (source: { last_synced_at?: number; fields_read?: number; status?: string }): boolean =>
  source.status === "active" && !!source.last_synced_at && (source.fields_read ?? 0) < FIELDS_VERSION;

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
 *  - `same`: no value changed. A read newer by the provider's own clock moves the row's time (so a
 *    late older event stays out) and nothing else. For a task with no row it leaves an empty one, or a
 *    clear that came first would be forgotten and the older value written. `clock: "read"` (a provider with
 *    no update time, whose time is the moment of the read) never writes for it, or every reconcile would
 *    write every row.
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
  if (!row && next.length === 0 && clock === "read") return "same";
  if (row) await ctx.db.patch(row._id, { fields: next, remote_updated_at: remoteUpdatedAt });
  else await ctx.db.insert("task_tracker_fields", { task_id: taskId, fields: next, remote_updated_at: remoteUpdatedAt });
  return row || next.length > 0 ? "written" : "same";
}

/* ---------------- The one read of a source's fields for tasks synced before them (S14.5) ---------------- */

const READ_PAGES = 10;
const READ_MAX_HOPS = 50;
const READ_BATCH = 25;
const READ_ATTEMPTS = 8;
const READ_RETRY_MS = 15 * 60_000;
/** How long a started read holds its source without a sign of life. Longer than the longest wait before a retry (7 x 15 minutes) and the run after it. */
export const READ_LEASE_MS = 3 * 60 * 60_000;

export type FieldsReadArgs = PullResume & { source_id: Id<"issue_sync_sources">; hop?: number; attempt?: number };
export type FieldsOfIssue = { id: string; remote_updated_at: number; fields: NormalizedFields };

/** `alive`: a run of the read began. `done`: it reached the end. `release`: it gave up, and a later reconcile takes it again. */
export type FieldsReadStep = "alive" | "done" | "release";

/**
 * Take the read of `sourceId`, or say how far it is. A read holds a lease, taken in the transaction that schedules it,
 * so two reconciles never start two, and each of its runs renews it. The version is stamped only at the end: a read
 * killed on its way (a timeout, a restart) says nothing more, its lease runs out and a later reconcile starts it again.
 */
export async function claimFieldsRead(ctx: any, sourceId: Id<"issue_sync_sources">, step?: FieldsReadStep): Promise<void> {
  const source = await ctx.db.get(sourceId);
  if (!source) return;
  const now = Date.now();
  if (step === "alive") await ctx.db.patch(sourceId, { fields_reading_at: now });
  else if (step === "release") await ctx.db.patch(sourceId, { fields_reading_at: undefined });
  else if (step === "done") await ctx.db.patch(sourceId, { fields_reading_at: undefined, fields_read: Math.max(source.fields_read ?? 0, FIELDS_VERSION) });
  else if (missesFields(source) && now - (source.fields_reading_at ?? 0) >= READ_LEASE_MS) {
    await ctx.db.patch(sourceId, { fields_reading_at: now });
    await ctx.scheduler.runAfter(0, internal.issueSync.readTrackerFields, { source_id: sourceId });
  }
}

/** Write a batch of the read of `sourceId`: the fields of tasks that source holds already, and nothing else of the issue. */
export async function writeFieldsRead(ctx: any, sourceId: Id<"issue_sync_sources">, provider: string, issues: readonly FieldsOfIssue[]): Promise<void> {
  const source = await ctx.db.get(sourceId);
  if (!source) return;
  for (const issue of issues) {
    const task = await taskForIssue(ctx, source, provider, issue.id);
    if (!task || String(task.external?.source_id) !== String(sourceId)) continue;
    // The page may be minutes old by now: whatever the task heard since is newer.
    if (issue.remote_updated_at < (task.external?.remote_updated_at ?? 0)) continue;
    await writeTrackerFields(ctx, task._id, provider, issue.fields, issue.remote_updated_at, adapterFor(provider).fieldClock);
  }
}

/**
 * Read pages of a source for its tasks' fields and go on in a new run while there are more. It never goes through
 * `applyRemote`: a read of every old issue there would start an agent for each one that carries the delegate label, and
 * fire the feed and the triggers. The reconcile goes on beside it with its usual window. A failed run (a rate limit)
 * tries its own pages again later instead of starting over.
 */
export async function readFieldsPages(ctx: any, args: FieldsReadArgs, connect: (source: any) => Promise<ProviderConn | null>): Promise<void> {
  const { source_id, page, after, hop = 0, attempt = 0 } = args;
  const again = (ms: number, next: Omit<FieldsReadArgs, "source_id">) => ctx.scheduler.runAfter(ms, internal.issueSync.readTrackerFields, { source_id, ...next });
  const say = (step: FieldsReadStep) => ctx.runMutation(internal.issueSync.startFieldsRead, { source_id, step });
  const source: any = await ctx.runQuery(internal.issueSync.getSource, { source_id });
  if (!source) return;
  if (source.status === "paused") return void (await say("release"));
  let conn: ProviderConn | null = null;
  try {
    await say("alive");
    conn = await connect(source);
    if (!conn) throw new Error("no_connection");
    const batch: FieldsOfIssue[] = [];
    const flush = async () => {
      if (batch.length > 0) await ctx.runMutation(internal.issueSync.applyFieldsRead, { source_id, provider: source.provider, issues: batch.splice(0) });
    };
    const { next } = await adapterFor(source.provider).pull(conn, source, { resume: { page, after }, maxPages: READ_PAGES, withoutComments: true }, async (issue) => {
      if (issue.fields && !issue.deleted) batch.push({ id: issue.id, remote_updated_at: issue.remote_updated_at, fields: issue.fields });
      if (batch.length >= READ_BATCH) await flush();
    });
    await flush();
    if (next && hop < READ_MAX_HOPS) return void (await again(0, { ...next, hop: hop + 1 }));
    if (next) console.error(`issueSync: ${source_id} still had pages after ${READ_MAX_HOPS} runs; the tasks on them get their tracker fields at their next change`);
    await say("done");
  } catch (error) {
    const message = scrubEndpoint(error instanceof Error ? error.message : String(error), conn?.endpoint, conn?.token ? [conn.token] : []);
    console.error(`issueSync.readTrackerFields ${source_id}: ${message}`);
    if (attempt + 1 < READ_ATTEMPTS) await again((attempt + 1) * READ_RETRY_MS, { page, after, hop, attempt: attempt + 1 });
    else await say("release");
  }
}
