// How an import goes on after a run (issue-sync.md S6): in a scheduled run when the listing has more pages than one run reads, and after
// the wait a rate limit asked for. Plain functions over `ctx`, no Convex function of their own.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { PullResume } from "./issueProviders/types";
import { FIELDS_VERSION } from "./trackerFields";

/** Continuations one import may chain, so a runaway listing ends (50 x 10 pages). */
const IMPORT_MAX_HOPS = 50;
/** Rate limits in a row, with no page read between them, an import waits out before it gives up. */
const IMPORT_MAX_STALLED = 20;

/** The longest an import waits out a rate limit, whatever Retry-After says: a header of a year must not park a source for a year. */
export const IMPORT_MAX_WAIT_MS = 6 * 60 * 60_000;

/** How long after a waiting chain's time its source still counts as waited on, so a run of the chain that is being made is not met by another. */
const IMPORT_WAIT_GRACE_MS = 15 * 60_000;

/** The source has an import waiting out a rate limit (or running after the wait): nothing else starts one for it. A chain that died stops counting. */
export const importWaits = (source: { import_wait?: { until: number } } | null | undefined, now = Date.now()): boolean =>
  !!source?.import_wait && now < source.import_wait.until + IMPORT_WAIT_GRACE_MS;

/**
 * What a run records on its source when it ends, waits or goes on (the one writer of `last_synced_at`, `last_error` and `import_wait`).
 * A wait that is alive belongs to its chain: a run that is not the chain (a reconcile, a continuation that lost) neither ends it nor takes
 * it over, and one that ends in an error leaves the chain's note alone. A source paused meanwhile gets no wait from the run that was reading it.
 */
export async function recordSynced(ctx: any, args: { source_id: Id<"issue_sync_sources">; error?: string; auth_failed?: boolean; round?: number; import_wait?: { chain: string; until: number }; chain?: string; fields_read?: number }): Promise<{ held: boolean }> {
  const now = Date.now();
  const source = await ctx.db.get(args.source_id);
  if (!source) return { held: false };
  const foreign = importWaits(source, now) && source.import_wait.chain !== (args.import_wait?.chain ?? args.chain);
  if (foreign && (args.import_wait || args.error)) return { held: false };
  if (args.import_wait && source.status === "paused") return { held: false };
  const patch: Record<string, any> = { updated_at: now, ...(foreign ? {} : { last_error: args.error, import_wait: args.import_wait }) };
  if (!args.error) {
    patch.last_synced_at = now;
    if (args.round !== undefined) patch.comment_round = Math.max(source.comment_round ?? 0, args.round + 1);
    if (args.fields_read !== undefined) patch.fields_read = Math.max(source.fields_read ?? 0, args.fields_read);
    // A parked source that syncs again is healthy again (a refreshed token, a reconnect): flip it back without a manual resume.
    if (source.status === "error") patch.status = "active";
  }
  // Only an auth failure parks the source: a transient 500 must not stop the next reconcile from trying again. A pause is the user's
  // word and wins over a failure that lands late from a sync already running: the error is recorded, the status stays paused.
  if (args.auth_failed && source.status !== "paused") patch.status = "error";
  await ctx.db.patch(args.source_id, patch);
  return { held: true };
}

/**
 * After a pull: a source with more pages than one run takes continues in a scheduled run, and is stamped synced only when the listing
 * ends. Stamping it at the page cap moved `last_synced_at` past issues never read, and the next reconcile's window then started after them.
 *
 * A run a rate limit stopped (`run.wait`) goes on from the page it was reading after the wait (at most `IMPORT_MAX_WAIT_MS`), so a big project
 * is not read from its first page again by every run that meets the limit. It counts no hop, and ends in an error when the limit stops it
 * `IMPORT_MAX_STALLED` times at the same page: the next sync then starts from the first page, as a new import. A source has one such chain:
 * it is named on the source (`import_wait`, with the time it goes on), a run that finds another waiting leaves it be, and a continuation
 * that is not the source's current chain stops (`importSource`). The hops of a chain carry its name, and each renews the wait, so a long
 * chain is never taken for a dead one.
 */
export async function finishPull(ctx: any, sourceId: Id<"issue_sync_sources">, since: number | undefined, next: PullResume | undefined, hop: number, round?: number, run: { chain?: string; wait?: number; stalled?: number } = {}) {
  if (next && run.wait !== undefined) {
    if ((run.stalled ?? 1) >= IMPORT_MAX_STALLED) throw new Error(`The import was stopped by the rate limit ${IMPORT_MAX_STALLED} times at the same page: it starts again from the first page at the next sync`);
    const wait = Math.min(run.wait, IMPORT_MAX_WAIT_MS);
    const chain = run.chain ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    // The source says so meanwhile, and a run that gets through clears it. A chain that finds another one current is the duplicate.
    const held: { held: boolean } = await ctx.runMutation(internal.issueSync.markSourceSynced, { source_id: sourceId, error: `Jira rate-limited the import (retry in ${Math.ceil(wait / 1000)}s): it goes on from the page it was reading`, import_wait: { chain, until: Date.now() + wait } });
    if (held.held) await ctx.scheduler.runAfter(wait, internal.issueSync.importSource, { source_id: sourceId, since, ...next, hop, round, limited: run.stalled ?? 1, chain });
    return;
  }
  if (next && hop < IMPORT_MAX_HOPS) {
    if (run.chain) {
      const renewed: { held: boolean } = await ctx.runMutation(internal.issueSync.markSourceSynced, { source_id: sourceId, error: "Jira rate-limited the import: it goes on from the page it was reading", import_wait: { chain: run.chain, until: Date.now() } });
      if (!renewed.held) return;
    }
    await ctx.scheduler.runAfter(0, internal.issueSync.importSource, { source_id: sourceId, since, ...next, hop: hop + 1, round, ...(run.chain ? { chain: run.chain } : {}) });
    return;
  }
  if (next) console.error(`issueSync: ${sourceId} still had pages after ${IMPORT_MAX_HOPS} runs; stamped synced without them`);
  // An import has read every task's fields on its way (S14), so the source needs no read of its own for them.
  await ctx.runMutation(internal.issueSync.markSourceSynced, { source_id: sourceId, round, fields_read: since === undefined ? FIELDS_VERSION : undefined, ...(run.chain ? { chain: run.chain } : {}) });
}

/**
 * A project the import minted (`addSourceFor` stamps its description) that
 * nothing ever landed in: no tasks, plans, docs or updates. Only such a
 * project is ever deleted on the import's behalf.
 */
export async function isEmptyImportedProject(ctx: any, project: any): Promise<boolean> {
  if (!/^Imported from (linear|github|kaneo|jira)$/.test(project.description ?? "")) return false;
  for (const [table, index] of [
    ["tasks", "by_project_id"],
    ["plans", "by_project_id"],
    ["docs", "by_project_id"],
    ["project_updates", "by_project_created"],
  ] as const) {
    const row = await ctx.db.query(table).withIndex(index, (q: any) => q.eq("project_id", project._id)).first();
    if (row) return false;
  }
  return true;
}
