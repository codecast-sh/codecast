// The dry run of ct-119743's two backfills, started by the server itself: no
// one runs it by hand and it needs no admin key. A cron (crons.ts, "tend the
// decision backfills' dry run") starts it once, in order:
//   1. decisionTeamBackfill over every answered decision (since 0), counting
//      the team_id it would set, change and clear;
//   2. decisionSearchBackfill over every answered decision, counting the
//      decision_search rows it would insert, replace and delete.
// It reads a page at a time, saves its place and totals in its one
// decision_backfill_runs row, and logs the totals of each step when that step
// ends. It writes nothing else: every page passes DRY_RUN, and nothing here
// takes a dry-run flag. The writes wait for a person's yes (@infra, Dec 27).
//
// A page that dies leaves the row "running" with no page scheduled: the cron
// finds it stale and schedules the page again from the saved cursor. A done
// run stays done, so it never starts twice. While the backend's scheduled jobs
// run late (lib/optionalWork), it waits.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation } from "./functions";
import { backfillPage } from "./decisionTeamBackfill";
import { searchBackfillPage } from "./decisionSearchBackfill";
import { skipsOptionalWork } from "./lib/optionalWork";

/** The only value either step is ever called with. */
const DRY_RUN = true;
export const RUN_NAME = "ct-119743 dry run";
export const TEAM_PAGE = 200;
export const SEARCH_PAGE = 100;
/** Between pages, so the run never takes a burst of production's capacity. */
export const PAGE_GAP_MS = 2_000;
/** A running row untouched this long lost its page chain; the cron schedules the page again. */
export const STALE_MS = 5 * 60_000;

type Run = Doc<"decision_backfill_runs">;
type Counts = Record<string, number>;

const add = (into: Counts, page: Record<string, unknown>, keys: readonly string[]): Counts =>
  Object.fromEntries(keys.map((k) => [k, (into[k] ?? 0) + (typeof page[k] === "number" ? (page[k] as number) : 0)]));

const TEAM_KEYS = ["scanned", "stamped", "set", "changed", "cleared", "team", "personal"] as const;
const SEARCH_KEYS = ["scanned", "inserted", "replaced", "deleted", "noTeam"] as const;

/**
 * Whether the search step's counts would come out differently after the team write: every decision whose team_id the
 * write sets, changes or clears gets a search row with that team, so its row would be inserted or replaced with the
 * team as written. The total number of rows to insert stays the same; which ones count as replaced may not.
 */
export function searchAfterTeamWrite(team: Counts): string {
  const moved = (team.set ?? 0) + (team.changed ?? 0) + (team.cleared ?? 0);
  return moved === 0
    ? "same: the team write would change no decision's team_id, so these counts stand after it"
    : `would differ: the team write changes the team_id of ${moved} answered decisions, whose search rows would carry the team as written; inserted stays the same, replaced may grow by up to ${moved}`;
}

/** The cron: start the run once, and pick up a page chain that died. */
export const tend = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> => {
    const run: Run | null = await ctx.db.query("decision_backfill_runs").withIndex("by_name", (q) => q.eq("name", RUN_NAME)).first();
    const now = Date.now();
    if (run?.status === "done") return "done";
    if (await skipsOptionalWork(ctx)) return "waiting: scheduled jobs run late";
    if (!run) {
      const id = await ctx.db.insert("decision_backfill_runs", { name: RUN_NAME, step: "team", status: "running", team: {}, search: {}, started_at: now, updated_at: now });
      await ctx.scheduler.runAfter(0, internal.decisionBackfillJob.page, { run: id });
      console.log(JSON.stringify({ decisionBackfillJob: "started", dryRun: DRY_RUN }));
      return "started";
    }
    if (now - run.updated_at < STALE_MS) return "running";
    await ctx.db.patch(run._id, { updated_at: now });
    await ctx.scheduler.runAfter(0, internal.decisionBackfillJob.page, { run: run._id });
    console.log(JSON.stringify({ decisionBackfillJob: "resumed", step: run.step }));
    return "resumed";
  },
});

/** One page of the step the run is on: its counts added to the totals, the next page scheduled or the step closed. */
export const page = internalMutation({
  args: { run: v.id("decision_backfill_runs") },
  handler: async (ctx, args): Promise<void> => {
    const run: Run | null = await ctx.db.get(args.run);
    if (!run || run.status !== "running") return;
    const now = Date.now();
    if (run.step === "team") {
      const got = await backfillPage(ctx, { dryRun: DRY_RUN, status: "answered", since: 0, cursor: run.cursor ?? null, numItems: TEAM_PAGE });
      const team = add(run.team, got, TEAM_KEYS);
      if (!got.done) {
        await ctx.db.patch(run._id, { team, cursor: got.cursor, updated_at: now });
        await ctx.scheduler.runAfter(PAGE_GAP_MS, internal.decisionBackfillJob.page, { run: run._id });
        return;
      }
      await ctx.db.patch(run._id, { team, step: "search", cursor: undefined, updated_at: now });
      console.log(JSON.stringify({ decisionTeamBackfill: { dryRun: DRY_RUN, status: "answered", since: 0, ...team } }));
      await ctx.scheduler.runAfter(PAGE_GAP_MS, internal.decisionBackfillJob.page, { run: run._id });
      return;
    }
    const got = await searchBackfillPage(ctx, { dryRun: DRY_RUN, cursor: run.cursor ?? null, numItems: SEARCH_PAGE });
    const search = add(run.search, got, SEARCH_KEYS);
    if (!got.done) {
      await ctx.db.patch(run._id, { search, cursor: got.cursor, updated_at: now });
      await ctx.scheduler.runAfter(PAGE_GAP_MS, internal.decisionBackfillJob.page, { run: run._id });
      return;
    }
    await ctx.db.patch(run._id, { search, status: "done", cursor: undefined, updated_at: now, finished_at: now });
    console.log(JSON.stringify({ decisionSearchBackfill: { dryRun: DRY_RUN, ...search, afterTeamWrite: searchAfterTeamWrite(run.team) } }));
  },
});
