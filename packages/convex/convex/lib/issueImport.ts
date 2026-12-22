// How an import goes on after a run (issue-sync.md S6): in a scheduled run when the listing has more pages than one run reads, and after
// the wait a rate limit asked for. Plain functions over `ctx`, no Convex function of their own.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { PullResume } from "./issueProviders/types";

/** Continuations one import may chain, so a runaway listing ends (50 x 10 pages). */
const IMPORT_MAX_HOPS = 50;
/** Rate limits in a row, with no page read between them, an import waits out before it gives up. */
const IMPORT_MAX_STALLED = 20;

/**
 * After a pull: a source with more pages than one run takes continues in a scheduled run, and is stamped synced only when the listing
 * ends. Stamping it at the page cap moved `last_synced_at` past issues never read, and the next reconcile's window then started after them.
 *
 * A run a rate limit stopped (`limit`) goes on from the page it was reading after the wait, so a big project is not read from its first
 * page again by every run that meets the limit. It counts no hop, and ends in an error when the limit stops it `IMPORT_MAX_STALLED` times
 * at the same page: the next sync then starts from the first page, as a new import.
 */
export async function finishPull(ctx: any, sourceId: Id<"issue_sync_sources">, since: number | undefined, next: PullResume | undefined, hop: number, round?: number, limit?: { wait: number; stalled: number }) {
  if (next && limit) {
    if (limit.stalled >= IMPORT_MAX_STALLED) throw new Error(`The import was stopped by the rate limit ${IMPORT_MAX_STALLED} times at the same page: it starts again from the first page at the next sync`);
    // The source says so meanwhile, and a run that gets through clears it.
    await ctx.runMutation(internal.issueSync.markSourceSynced, { source_id: sourceId, error: `Jira rate-limited the import (retry in ${Math.ceil(limit.wait / 1000)}s): it goes on from the page it was reading` });
    await ctx.scheduler.runAfter(limit.wait, internal.issueSync.importSource, { source_id: sourceId, since, ...next, hop, round, limited: limit.stalled });
    return;
  }
  if (next && hop < IMPORT_MAX_HOPS) {
    await ctx.scheduler.runAfter(0, internal.issueSync.importSource, { source_id: sourceId, since, ...next, hop: hop + 1, round });
    return;
  }
  if (next) console.error(`issueSync: ${sourceId} still had pages after ${IMPORT_MAX_HOPS} runs; stamped synced without them`);
  await ctx.runMutation(internal.issueSync.markSourceSynced, { source_id: sourceId, round });
}
