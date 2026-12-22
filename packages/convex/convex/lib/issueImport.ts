// How an import goes on after a run (issue-sync.md S6): in a scheduled run when the listing has more pages than one run reads, and after
// the wait a rate limit asked for. Plain functions over `ctx`, no Convex function of their own.

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { PullResume } from "./issueProviders/types";

/** Continuations one import may chain, so a runaway listing ends (50 x 10 pages). */
const IMPORT_MAX_HOPS = 50;
/** Rate limits in a row, with no page read between them, an import waits out before it gives up. */
const IMPORT_MAX_STALLED = 20;

/** How long after a waiting chain's time its source still counts as waited on, so a run of the chain that is being made is not met by another. */
const IMPORT_WAIT_GRACE_MS = 15 * 60_000;

/** The source has an import waiting out a rate limit (or running after the wait): nothing else starts one for it. A chain that died stops counting. */
export const importWaits = (source: { import_wait?: { until: number } } | null | undefined, now = Date.now()): boolean =>
  !!source?.import_wait && now < source.import_wait.until + IMPORT_WAIT_GRACE_MS;

/**
 * After a pull: a source with more pages than one run takes continues in a scheduled run, and is stamped synced only when the listing
 * ends. Stamping it at the page cap moved `last_synced_at` past issues never read, and the next reconcile's window then started after them.
 *
 * A run a rate limit stopped (`run.wait`) goes on from the page it was reading after the wait, so a big project is not read from its first
 * page again by every run that meets the limit. It counts no hop, and ends in an error when the limit stops it `IMPORT_MAX_STALLED` times
 * at the same page: the next sync then starts from the first page, as a new import. A source has one such chain: it is named on the source
 * (`import_wait`, with the time it goes on), a run that finds another waiting leaves it be, and a continuation that is not the source's
 * current chain stops (`importSource`). The hops of a chain carry its name.
 */
export async function finishPull(ctx: any, sourceId: Id<"issue_sync_sources">, since: number | undefined, next: PullResume | undefined, hop: number, round?: number, run: { chain?: string; wait?: number; stalled?: number } = {}) {
  if (next && run.wait !== undefined) {
    if ((run.stalled ?? 1) >= IMPORT_MAX_STALLED) throw new Error(`The import was stopped by the rate limit ${IMPORT_MAX_STALLED} times at the same page: it starts again from the first page at the next sync`);
    const chain = run.chain ?? `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    // The source says so meanwhile, and a run that gets through clears it. A chain that finds another one current is the duplicate.
    const held: { held: boolean } = await ctx.runMutation(internal.issueSync.markSourceSynced, { source_id: sourceId, error: `Jira rate-limited the import (retry in ${Math.ceil(run.wait / 1000)}s): it goes on from the page it was reading`, import_wait: { chain, until: Date.now() + run.wait } });
    if (held.held) await ctx.scheduler.runAfter(run.wait, internal.issueSync.importSource, { source_id: sourceId, since, ...next, hop, round, limited: run.stalled ?? 1, chain });
    return;
  }
  if (next && hop < IMPORT_MAX_HOPS) {
    await ctx.scheduler.runAfter(0, internal.issueSync.importSource, { source_id: sourceId, since, ...next, hop: hop + 1, round, ...(run.chain ? { chain: run.chain } : {}) });
    return;
  }
  if (next) console.error(`issueSync: ${sourceId} still had pages after ${IMPORT_MAX_HOPS} runs; stamped synced without them`);
  await ctx.runMutation(internal.issueSync.markSourceSynced, { source_id: sourceId, round });
}
