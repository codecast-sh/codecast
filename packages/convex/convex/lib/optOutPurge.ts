// What a person's telemetry opt-out (lib/telemetryOptOut.ts) removes of what the server already holds, a bounded page
// per transaction (ingest.purgeOptedOut runs one and schedules the next). Nothing here keeps a cursor: every row it
// handles leaves the index it was found by (deleted, or for a recording replaced by the bare stub of lib/replayWrites
// dropOptedOutReplay, which names no person), so the next page starts where the data says, a rerun finds nothing to
// do, and a run stops the moment the flag is off again.
//
// Per person, in this order:
//   daemon_logs      their uploaded log lines (by_user_timestamp).
//   replays          their recordings (by_user_started, user.id): the row becomes the stub, its chunks, DOM chunks
//                    and import state leave the bucket (replays.deleteChunks), its cached timeline is deleted, and
//                    the source's tallies move (moveTally), so the list totals stay exact.
//   event_samples    their error occurrences (by_user_at, user.id), with the group's sample_count kept true.
//   event_group_users the aliases they were counted by (by_user_key: their id and email), with the group's `users`
//                    count taken down by one where that was their last alias in the group.
// What stays: the groups themselves and their occurrence counts (they name nobody), other people's rows, and the
// stylesheets recordings of a day share by content.
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { dropOptedOutReplay } from "./replayWrites";
import { tallyFields, tallyJson, tallyOf } from "./groupWrite";
import { userKeys } from "./groupPeople";
import { rowOptedOut } from "./telemetryOptOut";

/** Cost units one transaction spends before it schedules the next page. A recording costs more than a log line: it moves a tally and a bucket delete. */
export const PURGE_BUDGET = 100;
const COST = { log: 1, replay: 10, sample: 2, alias: 1 } as const;

type Ctx = { db: any; scheduler: any };

/** A numeric field of a group, on its row and on the tally that may hold it ahead of the row, taken down by `n`. */
async function shrinkGroup(ctx: Ctx, groupId: Id<"event_groups">, field: "sample_count" | "users", n: number): Promise<void> {
  const group: Doc<"event_groups"> | null = await ctx.db.get(groupId);
  if (!group) return;
  if (typeof group[field] === "number") await ctx.db.patch(groupId, { [field]: Math.max(0, (group[field] as number) - n) });
  const tally = await tallyOf(ctx, groupId);
  const held = tally ? tallyFields(tally.fields_json) : null;
  if (tally && typeof held?.[field] === "number") await ctx.db.patch(tally._id, { fields_json: tallyJson({ ...held, [field]: Math.max(0, (held[field] as number) - n) }) });
}

async function purgeLogs(ctx: Ctx, userId: Id<"users">, budget: number): Promise<number> {
  const rows: Doc<"daemon_logs">[] = await ctx.db.query("daemon_logs").withIndex("by_user_timestamp", (q: any) => q.eq("user_id", userId)).take(Math.floor(budget / COST.log));
  for (const r of rows) await ctx.db.delete(r._id);
  return rows.length * COST.log;
}

async function purgeReplays(ctx: Ctx, userId: Id<"users">, budget: number, now: number): Promise<number> {
  const rows: Doc<"replays">[] = await ctx.db.query("replays").withIndex("by_user_started", (q: any) => q.eq("user.id", String(userId))).take(Math.max(1, Math.floor(budget / COST.replay)));
  for (const row of rows) {
    const source: Doc<"event_sources"> | null = await ctx.db.get(row.source_id);
    if (source) await dropOptedOutReplay(ctx, source, row.external_id, now, String(userId));
    else await ctx.db.delete(row._id); // its source was removed: nothing can sign a chunk for it, so no stub is needed
    // dropOptedOutReplay blanks the cached timeline in place (it runs inside the ingest batch); here it can go.
    for (const t of await ctx.db.query("replay_timelines").withIndex("by_replay", (q: any) => q.eq("replay_id", row._id)).collect()) await ctx.db.delete(t._id);
    if (!source) {
      const keys = [...row.chunk_keys, ...(row.dom_chunk_keys ?? []), ...[row.import_rest?.carry_key, row.read_to?.carry_key].filter((k): k is string => !!k)];
      if (keys.length) await ctx.scheduler.runAfter(0, internal.replays.deleteChunks, { keys, attempt: 0 });
    }
  }
  return rows.length * COST.replay;
}

async function purgeSamples(ctx: Ctx, userId: Id<"users">, budget: number): Promise<number> {
  const rows: Doc<"event_samples">[] = await ctx.db.query("event_samples").withIndex("by_user_at", (q: any) => q.eq("user.id", String(userId))).take(Math.max(1, Math.floor(budget / COST.sample)));
  const perGroup = new Map<Id<"event_groups">, number>();
  for (const s of rows) {
    await ctx.db.delete(s._id);
    perGroup.set(s.group_id, (perGroup.get(s.group_id) ?? 0) + 1);
  }
  for (const [groupId, n] of perGroup) await shrinkGroup(ctx, groupId, "sample_count", n);
  return rows.length * COST.sample;
}

/** The keys a group counted this person by: their id, and the email their account holds (lib/groupPeople userKeys). */
export function aliasKeys(userId: Id<"users">, user: { email?: string } | null): string[] {
  return userKeys({ id: String(userId), email: user?.email });
}

async function purgeAliases(ctx: Ctx, keys: string[], budget: number): Promise<number> {
  let spent = 0;
  for (const key of keys) {
    const rows: Doc<"event_group_users">[] = await ctx.db.query("event_group_users").withIndex("by_user_key", (q: any) => q.eq("user_key", key)).take(Math.max(0, Math.floor((budget - spent) / COST.alias)));
    const groups = new Set<Id<"event_groups">>();
    for (const r of rows) {
      await ctx.db.delete(r._id);
      groups.add(r.group_id);
    }
    spent += rows.length * COST.alias;
    // A person counts once in a group whichever alias arrived: the count drops when the last of theirs is gone.
    for (const groupId of groups) {
      let left = false;
      for (const other of keys) {
        if (await ctx.db.query("event_group_users").withIndex("by_group_user", (q: any) => q.eq("group_id", groupId).eq("user_key", other)).first()) left = true;
      }
      if (!left) await shrinkGroup(ctx, groupId, "users", 1);
    }
  }
  return spent;
}

/**
 * One page of the person's rows removed. Answers whether more may remain: true when the page spent its whole
 * budget, so the caller schedules another. Stops (false) when the person is gone or has turned the opt-out off.
 */
export async function purgeOptedOutPage(ctx: Ctx, userId: Id<"users">, now: number): Promise<boolean> {
  const user: Doc<"users"> | null = await ctx.db.get(userId);
  if (!user || !rowOptedOut(user)) return false;
  let left = PURGE_BUDGET;
  left -= await purgeLogs(ctx, userId, left);
  if (left > 0) left -= await purgeReplays(ctx, userId, left, now);
  if (left > 0) left -= await purgeSamples(ctx, userId, left);
  if (left > 0) left -= await purgeAliases(ctx, aliasKeys(userId, user), left);
  return left <= 0;
}
