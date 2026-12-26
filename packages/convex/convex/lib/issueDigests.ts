// What Jira said and what we said to it, as digests, kept apart from the task (issue-sync.md S14, "The digests"). A plain hash of a short title can be guessed, so these never ride
// on the task record, which every client query, the sync log and the CLI send: they are one row a task in `issue_sync_digests`, read and written only by the sync engine.
import type { Id } from "../_generated/dataModel";

export const DIGESTS = ["seen", "sent", "from_jira", "wrote_ever", "pushed_over"] as const;
const rowOf = (ctx: any, task_id: Id<"tasks">) => ctx.db.query("issue_sync_digests").withIndex("by_task_id", (q: any) => q.eq("task_id", task_id)).first();

/** The task with its digests laid on its `external`, for the engine's logic (a Jira task only: another provider keeps its own where they were). */
export async function withDigests<T>(ctx: any, task: T): Promise<T & { external?: any }> {
  const jira: any = task;
  if (jira?.external?.provider !== "jira") return jira;
  const { _id, _creationTime, task_id, ...digests } = (await rowOf(ctx, jira._id)) ?? {};
  return { ...jira, external: { ...jira.external, ...digests } };
}

/** An `external` split into what the task keeps and the digests it names (a Jira task's only, else null). */
export function splitDigests(ext: any): [any, Record<string, any> | null] {
  if (ext?.provider !== "jira") return [ext, null];
  const plain: Record<string, any> = { ...ext };
  const digests: Record<string, any> = {};
  for (const key of DIGESTS) { if (ext[key] !== undefined) digests[key] = ext[key]; delete plain[key]; }
  return [plain, digests];
}

/**
 * `ctx.db.patch` for a Jira task whose `external` is whole and carries its digests (read with `withDigests`): they go to the task's row and never to the task, and a digest the
 * object does not carry is taken out of the row. Every write of an `external` that carries digests goes through here or `patchExternal`.
 */
export async function patchWithDigests(ctx: any, task_id: Id<"tasks">, fields: Record<string, any>): Promise<void> {
  const [plain, digests] = splitDigests(fields.external);
  await ctx.db.patch(task_id, fields.external ? { ...fields, external: plain } : fields);
  if (digests) await saveDigests(ctx, task_id, digests);
}

/** The digests of a task set to exactly `digests` (a row with none holds nothing). The row goes with its task only (`tasks.adminDeleteTask`, and a team's deletion, lib/deletionPlans): a source removed and added again finds what Jira said still on record. */
export async function saveDigests(ctx: any, task_id: Id<"tasks">, digests: Record<string, any>): Promise<void> {
  const row = await rowOf(ctx, task_id);
  if (row) await ctx.db.replace(row._id, { task_id, ...digests });
  else if (Object.keys(digests).length > 0) await ctx.db.insert("issue_sync_digests", { task_id, ...digests });
}

/**
 * `ctx.db.patch` of a task's `external` that changes none of the digests (a lease, a hold, a note): whatever digests the object carries (it may come from a task read with `withDigests`)
 * are left out of the task, and the row is not touched. The one way the engine writes an `external` without `patchWithDigests`: no other file patches or inserts one (`jiraDigests.test.ts`).
 */
export async function patchExternal(ctx: any, task_id: Id<"tasks">, external: any): Promise<void> {
  await ctx.db.patch(task_id, { external: splitDigests(external)[0] });
}
