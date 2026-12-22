// A person's telemetry opt-out (users.telemetry_opt_out, off when absent): the one place the server asks. A leaf
// over the db, so the log upload, the ingest door and the analytics sender can each import it without a cycle.
// Only what the person's own clients volunteer is covered: sync, heartbeats and what the product needs stay on.
import type { DatabaseReader } from "../_generated/server";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internal } from "../_generated/api";

type Reader = { db: Pick<DatabaseReader, "get" | "normalizeId"> };

/** Whether this users row has opted out. */
export function rowOptedOut(user: { telemetry_opt_out?: boolean } | null | undefined): boolean {
  return user?.telemetry_opt_out === true;
}

/** Whether the person behind a Convex user id has opted out. */
export async function userOptedOut(ctx: Pick<Reader, "db">, userId: Id<"users">): Promise<boolean> {
  return rowOptedOut(await ctx.db.get(userId));
}

/**
 * The ids, out of strings a client named itself with, that belong to a person who opted out. A string that is no
 * users id (another product's own user ids reach the ingest door too) is skipped, never looked up.
 */
export async function optedOutAmong(ctx: Reader, ids: Iterable<string | undefined>): Promise<Set<string>> {
  const out = new Set<string>();
  for (const raw of new Set(ids)) {
    const id = raw ? ctx.db.normalizeId("users", raw) : null;
    if (id && (await userOptedOut(ctx, id))) out.add(raw!);
  }
  return out;
}

/** Whether the person a personal source (workspace `user:<id>`) belongs to has opted out. A team source names nobody. */
export async function sourceOwnerOptedOut(ctx: Reader, workspace: string): Promise<boolean> {
  if (!workspace.startsWith("user:")) return false;
  const id = ctx.db.normalizeId("users", workspace.slice("user:".length));
  return id ? await userOptedOut(ctx, id) : false;
}

// How the purge of a person's stored data (ingest.purgeOptedOut, lib/optOutPurge.ts) is scheduled, and what keeps it alive
// when a page fails. It lives here, a leaf users.ts (the setter) already imports, so the setter takes no module of the
// purge with it.
//
// A page that throws rolls back whatever it scheduled, so the next page of the chain is never queued and nothing would
// start the run again short of the person turning the setting off and on. So the retry is queued by the page BEFORE it
// (or by the entry that started the run), in a transaction that has already committed: every page is scheduled together
// with a retry of itself some minutes later (ingest.purgeRetry), and the page carries that retry's id. A page that
// runs cancels its retry, whether or not more follows. A page that throws cancels nothing, so its retry fires,
// schedules the page again with a later retry behind it, and the run goes on once the cause is gone.
//
// Limits: PURGE_RETRY_MS.length retries per failing page, over a little more than a day (5 min, 30 min, 2 h, 6 h, 24 h).
// A page that fails past the last one ends the run, and the person (or ingest.backfillOptedOutPurge) starts it again.
// A retry that fires while its page is only late (the scheduler was backed up) runs a second chain beside the first:
// pages are idempotent, so both end when nothing is left.

/** The wait before the retry behind a page, by how many retries came before it. */
export const PURGE_RETRY_MS = [5 * 60_000, 30 * 60_000, 2 * 3_600_000, 6 * 3_600_000, 24 * 3_600_000] as const;

/** Schedules a page of the person's purge, with the retry behind it (none behind the last one's attempt). */
export async function schedulePurgePage(ctx: Pick<MutationCtx, "scheduler">, userId: Id<"users">, attempt = 0): Promise<void> {
  const wait = PURGE_RETRY_MS[attempt];
  const watch = wait === undefined ? undefined : await ctx.scheduler.runAfter(wait, internal.ingest.purgeRetry, { user_id: userId, attempt: attempt + 1 });
  await ctx.scheduler.runAfter(0, internal.ingest.purgeOptedOut, { user_id: userId, ...(watch ? { watch } : {}) });
}
