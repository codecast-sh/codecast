// How often a secret was read, last when and from which session, in a
// secret_uses row of its own. Every read judges access on the `secrets` row,
// so counting there made each count a write conflict for the reads running
// beside it: a key many agents share failed its reads after Convex's retries.
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";

type SecretUses = Pick<Doc<"secret_uses">, "last_used_at" | "last_used_by_conversation" | "use_count">;

const USE_KINDS = new Set(["read", "signed_in"]);

const usesRow = async (ctx: any, secretId: Id<"secrets">): Promise<Doc<"secret_uses"> | null> =>
  await ctx.db.query("secret_uses").withIndex("by_secret", (q: any) => q.eq("secret_id", secretId)).unique();

/** The secret's counters. One not read since they moved here still has them on its own row (LEGACY). */
export async function usesOf(ctx: any, secret: Doc<"secrets">): Promise<Partial<SecretUses>> {
  const { last_used_at, last_used_by_conversation, use_count } = (await usesRow(ctx, secret._id)) ?? secret;
  return { last_used_at, last_used_by_conversation, use_count };
}

/** Fold the read events since the last count, up to `through`, into the counters. Returns how many it counted. */
async function countUses(ctx: any, secret: Doc<"secrets">, through: number): Promise<number> {
  const held = await usesRow(ctx, secret._id);
  const before: Partial<SecretUses> = held ?? secret;
  const from = before.last_used_at ?? 0;
  if (through <= from) return 0;
  const events: Doc<"secret_events">[] = await ctx.db.query("secret_events").withIndex("by_secret_at", (q: any) => q.eq("secret_id", secret._id).gt("at", from).lte("at", through)).collect();
  const uses = events.filter((e) => USE_KINDS.has(e.kind));
  const last = uses.at(-1);
  if (!last) return 0;
  const next = { last_used_at: last.at, last_used_by_conversation: last.conversation_id, use_count: (before.use_count ?? 0) + uses.length };
  if (held) await ctx.db.patch(held._id, next);
  else await ctx.db.insert("secret_uses", { secret_id: secret._id, ...next });
  return uses.length;
}

const USE_TALLY_SETTLE_MS = 10_000;
const USE_TALLY_PAGE = 1000;
/** Where the first pass starts, before the newest count made ahead of it: those counts ran out of order by seconds. */
const USE_TALLY_FIRST_BACK_MS = 15 * 60_000;

/**
 * Reads are counted in one pass every few minutes (crons.ts), and never on the
 * secret's own row, which every read of it loads: counting there, inside the
 * read or after it, failed other reads of a busy secret on write conflicts.
 * The read's event is the record; the pass folds the events since each
 * secret's last count into secret_uses. The counts ride
 * `list`, which every open window holds live: counted ten seconds after each
 * read, they re-sent the whole list about once a second (2027-01-01: 12,207
 * counts and 10,364 runs of `list` in an hour, 626 kB each).
 *
 * Each pass goes on from the last read counted (secret_tally_state), a page at
 * a time, so reads left by missed or failed passes are counted however long
 * the gap was. It stops short of now: by then every read that started before
 * the cutoff has committed, so nothing is counted twice or skipped.
 */
export async function tallyReads(ctx: any, args: { through?: number; page?: number }): Promise<number> {
  const through = args.through ?? Date.now() - USE_TALLY_SETTLE_MS;
  const page = args.page ?? USE_TALLY_PAGE;
  const state = await ctx.db.query("secret_tally_state").first();
  const from = state?.cursor ?? Math.max(0, ...(await ctx.db.query("secret_uses").collect()).map((u: Doc<"secret_uses">) => u.last_used_at)) - USE_TALLY_FIRST_BACK_MS;
  const events: Doc<"secret_events">[] = await ctx.db.query("secret_events").withIndex("by_creation_time", (q: any) => q.gt("_creationTime", from).lte("_creationTime", through)).take(page);
  const last = events.at(-1);
  if (!last) return 0;
  // A read's own clock and its row's can differ within a millisecond: count to the later, so none of the page is left.
  const end = Math.max(last._creationTime, ...events.map((e) => e.at));
  const ids = [...new Set(events.flatMap((e) => (e.secret_id && USE_KINDS.has(e.kind) ? [e.secret_id] : [])))];
  const counted = await Promise.all(ids.map(async (id) => {
    const row = await ctx.db.get(id);
    return row ? countUses(ctx, row, end) : 0;
  }));
  // Saved with the page's counts, or not at all.
  if (state) await ctx.db.patch(state._id, { cursor: last._creationTime });
  else await ctx.db.insert("secret_tally_state", { cursor: last._creationTime });
  if (events.length === page) await ctx.scheduler.runAfter(0, internal.secrets.tallyReads, { through, page: args.page });
  return counted.reduce((sum, n) => sum + n, 0);
}

/** The secret is being deleted. */
export async function dropUses(ctx: any, secretId: Id<"secrets">): Promise<void> {
  const held = await usesRow(ctx, secretId);
  if (held) await ctx.db.delete(held._id);
}
