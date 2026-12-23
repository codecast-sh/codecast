// One push at a time per task, for a provider whose write carries no version
// (issue-sync.md S13, S14). Kaneo and Jira take a write and say nothing about order: two
// pushes of one task in flight can land in either order, and Kaneo then holds
// the older value while `seen` records the newer one. So a push takes a lease
// on the task before it reads the task's values, a push that finds the lease
// taken leaves its fields on the task, and the holder pushes them when it ends.
// Pushes then land in the order they read, and each reads what is newest.
// The pure half: what the task holds while a push runs (`issuePush.ts` runs it).

import { internal } from "../_generated/api";
import { textHash } from "./issueProviders/jiraMapping";

/** Providers whose pushes take the lease. The rest keep a plain push. */
const ORDERED_PUSH_PROVIDERS = new Set(["kaneo", "jira"]);
export const pushesInOrder = (provider: string | undefined): boolean => ORDERED_PUSH_PROVIDERS.has(provider ?? "");

/** A push that has held the lease this long is taken to be dead (an action runs for minutes at most). */
export const LEASE_MS = 5 * 60_000;

export const union = (a: readonly string[] | undefined, b: readonly string[] | undefined): string[] => [...new Set([...(a ?? []), ...(b ?? [])])];

/** The fields still unconfirmed (`external.unconfirmed`: edited here, not yet accepted by Jira) once `gone` were accepted, or a read took Jira's value over them. */
export const unconfirmedAfter = (ext: any, gone: readonly string[]): { unconfirmed?: string[] } => {
  const left = (ext.unconfirmed ?? []).filter((f: string) => !gone.includes(f));
  return { unconfirmed: left.length ? left : undefined };
};

/** What a push sends of a task, by field and as a digest: the push keeps it, and its stamp clears a field of `unconfirmed` only when the task still holds what was sent (an edit made while the push ran has not reached its own push yet). */
export const holdsOf = (t: any): Record<string, string> => ({ title: textHash(t.title ?? ""), description: textHash(t.description ?? ""), labels: textHash([...(t.labels ?? [])].sort().join("\u0000")), status: String(t.status ?? ""), assignee: String(t.assignee ?? "") });

/** The note a push stamps: its own error, then what the adapter keeps of the task's last note when the fields that went through do not replace it (a Jira description that was not sent). */
export const noteAfter = (adapter: { keptNote?(note: string | undefined, pushed: readonly string[]): string | undefined }, last: string | undefined, error: string | undefined, pushed: readonly string[]): string | undefined => {
  const kept = adapter.keptNote?.(last, pushed);
  return kept && !error?.includes(kept) ? [error, kept].filter(Boolean).join(" ").slice(0, 500) : error;
};

/** Schedule a push of `task`. A Jira push carries the level number the task is at now (a retry its own, in `args`), so one that runs after a level and its lift sends nothing (issue-sync.md S14). */
export const pushAfter = (ctx: any, wait: number, task: any, args: Record<string, unknown>) =>
  ctx.scheduler.runAfter(wait, internal.issueSync.pushTask, { task_id: task._id, ...(task.external?.provider === "jira" ? { level_n: task.external.level_n ?? 0 } : {}), ...args });
const live = (ext: any, now: number): boolean => ext?.push_lease !== undefined && now - ext.push_lease < LEASE_MS;

/**
 * The fields a push of this task is writing or has waiting, while its lease is
 * live. A read of Kaneo meanwhile shows a value in flight: the push's own
 * PATCH, or the one it replaces. Applying it would undo a newer local edit and
 * recording it would hide a real change, so a read leaves these fields to the
 * first read after the push ends (the next reconcile or delivery). Every field
 * that waits does so behind a lease, so a push that never runs cannot guard a
 * field past the lease's expiry.
 */
export function pushingFields(ext: any, now: number = Date.now()): Set<string> {
  return live(ext, now) ? new Set(union(ext.push_fields, ext.push_queued)) : new Set();
}

/** `ext` held by a new push that writes `fields`. The lease only ever grows, so an old holder's end can never match a new one. */
function grant(ext: any, fields: string[], now: number) {
  const { push_queued: _q, ...rest } = ext;
  const lease = Math.max(now, (ext.push_lease ?? 0) + 1);
  return { lease, fields, external: { ...rest, push_lease: lease, push_fields: fields } };
}

/**
 * The `external` to store when a push asks to begin, and whether it may. A
 * taken lease queues the push's fields; a free or expired one is the push's,
 * and it carries every field queued so far, and the fields of the holder it
 * takes over from, whose PATCH may not have landed. A push the lease was
 * already granted to (`claim`, from the end that scheduled it) is the holder.
 */
export function beginPush(ext: any, fields: string[], now: number, claim?: number): { external: any; lease?: number; fields?: string[]; busy?: true; granted?: true } {
  if (live(ext, now)) {
    if (claim !== undefined && ext.push_lease === claim) return { lease: claim, fields: union(ext.push_fields, fields), external: ext, granted: true };
    return { busy: true, external: { ...ext, push_queued: union(ext.push_queued, fields) } };
  }
  return grant(ext, union(union(ext.push_queued, ext.push_fields), fields), now);
}

/**
 * The `external` once the push holding `lease` is over. The fields to push next
 * are the queue, and the lease is handed to that push at once: they stay
 * guarded, and a follow-up that never runs is covered by the lease's expiry
 * like any dead holder. When the holder died (`expired`) its own fields go
 * again too, as its PATCH may not have landed. Not the holder's: nothing
 * changes.
 */
export function endPush(ext: any, lease: number, now: number, expired = false): { external: any; next?: { lease: number; fields: string[] } } | null {
  if (ext.push_lease !== lease) return null;
  const { push_lease: _l, push_fields: own, push_queued: queued, ...rest } = ext;
  const fields = expired ? union(queued, own) : (queued ?? []);
  if (fields.length === 0) return { external: rest };
  const next = grant({ ...rest, push_lease: lease }, fields, now);
  return { external: next.external, next: { lease: next.lease, fields } };
}

/**
 * A stamp from a push that no longer holds the lease (a later push took it
 * over) records nothing. Its write, or the one that failed, may have landed
 * after the newer push's, so the fields it was writing (`built.fields`) are
 * pushed again: queued behind the push that holds the task, or granted a push
 * at once. Null when the stamp's lease is still the task's.
 */
export function lostStamp(ext: any, args: { fields: string[]; built?: { lease?: number; fields?: string[] } }, now: number): { external: any; next?: { lease: number; fields: string[] } } | null {
  if (args.built?.lease === undefined || ext.push_lease === args.built.lease) return null;
  const fields = args.built.fields ?? args.fields;
  if (fields.length === 0) return { external: ext };
  if (live(ext, now)) return { external: { ...ext, push_queued: union(ext.push_queued, fields) } };
  const next = grant(ext, union(ext.push_queued, fields), now);
  return { external: next.external, next: { lease: next.lease, fields: next.fields } };
}

/** What a read that rewrites `external` keeps of the push in progress, and of the fields held back from one. */
export function pushStateOf(prev: any) {
  return { push_lease: prev?.push_lease, push_fields: prev?.push_fields, push_queued: prev?.push_queued, held_fields: prev?.held_fields };
}
