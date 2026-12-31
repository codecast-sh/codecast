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
//                    The moment its save opened goes with it, with the judges' runs, agent reviews and stored bodies
//                    (lib/optOutMoments.ts).
//   event_samples    their error occurrences (by_user_at, user.id), with the group's sample_count kept true, and the
//                    aliases they were counted by in those groups (id, email, name), the group's `users` count down
//                    by one. A group only they ever hit is deleted with its rows (lib/optOutGroups.ts).
//   event_group_users their id alias in groups no sample of theirs reaches any more, with their other aliases there.
// What stays: groups other people also hit, with their occurrence counts (they name nobody), other people's rows, the
// signals a judge filed from a recording (grouped among other people's findings), and the stylesheets recordings of a
// day share by content.
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { dropOptedOutReplay, replayObjectKeys } from "./replayWrites";
import { purgeAliases, purgeSamples } from "./optOutGroups";
import { purgeReplayMoments } from "./optOutMoments";
import { noteRequestedLogDelete } from "./recordsKept";
import { rowOptedOut } from "./telemetryOptOut";

/** Cost units one transaction spends before it schedules the next page. A recording costs more than a log line: it moves a tally and a bucket delete. */
export const PURGE_BUDGET = 100;
const COST = { log: 1, replay: 10 } as const;

type Ctx = { db: any; scheduler: any };

async function purgeLogs(ctx: Ctx, userId: Id<"users">, budget: number): Promise<number> {
  const rows: Doc<"daemon_logs">[] = await ctx.db.query("daemon_logs").withIndex("by_user_timestamp", (q: any) => q.eq("user_id", userId)).take(Math.floor(budget / COST.log));
  for (const r of rows) await ctx.db.delete(r._id);
  await noteRequestedLogDelete(ctx, userId, rows.length);
  return rows.length * COST.log;
}

async function purgeReplays(ctx: Ctx, userId: Id<"users">, budget: number, now: number): Promise<number> {
  const rows: Doc<"replays">[] = await ctx.db.query("replays").withIndex("by_user_started", (q: any) => q.eq("user.id", String(userId))).take(Math.max(1, Math.floor(budget / COST.replay)));
  for (const row of rows) {
    const source: Doc<"event_sources"> | null = await ctx.db.get(row.source_id);
    if (source) await dropOptedOutReplay(ctx, source, row.external_id, now, String(userId), { row, momentsPurged: true });
    else await ctx.db.delete(row._id); // its source was removed: nothing can sign a chunk for it, so no stub is needed
    // dropOptedOutReplay blanks the cached timeline in place (it runs inside the ingest batch); here it can go.
    for (const t of await ctx.db.query("replay_timelines").withIndex("by_replay", (q: any) => q.eq("replay_id", row._id)).collect()) await ctx.db.delete(t._id);
    if (!source) {
      const keys = replayObjectKeys(row);
      if (keys.length) await ctx.scheduler.runAfter(0, internal.replays.deleteChunks, { keys, attempt: 0 });
    }
    // The moment its save opened, with the judges' runs and stored bodies: all of it was made from this one recording.
    await purgeReplayMoments(ctx, row.source_id, row.short_id);
  }
  return rows.length * COST.replay;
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
  if (left > 0) left -= await purgeSamples(ctx, userId, user, left);
  if (left > 0) left -= await purgeAliases(ctx, userId, user, left);
  return left <= 0;
}
