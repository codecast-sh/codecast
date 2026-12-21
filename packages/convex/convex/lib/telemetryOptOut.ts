// A person's telemetry opt-out (users.telemetry_opt_out, off when absent): the one place the server asks. A leaf
// over the db, so the log upload, the ingest door and the analytics sender can each import it without a cycle.
// Only what the person's own clients volunteer is covered: sync, heartbeats and what the product needs stay on.
import type { DatabaseReader } from "../_generated/server";
import type { Id } from "../_generated/dataModel";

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
