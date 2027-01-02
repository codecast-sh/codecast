// The dry run of ct-119743's two backfills, started by the server itself: no
// one runs it by hand and it needs no admin key. A cron (crons.ts, "tend the
// decision backfills' dry run") starts it once, in order:
//   1. decisionTeamBackfill over every answered decision (since 0), counting
//      the team_id it would set, change and clear, the priority cards it leaves
//      alone, and the closed pages whose team the stamp would open or close;
//   2. decisionSearchBackfill over every answered decision, counting the
//      decision_search rows it would insert, replace and delete.
// It reads a page at a time, saves its place and totals in its one
// decision_backfill_runs row, and logs the totals of each step when that step
// ends. It writes nothing else: every page passes DRY_RUN, and nothing here
// takes a dry-run flag. The writes wait for a person's yes (@infra, Dec 27).
//
// A page that dies leaves the row "running" with no page scheduled: the cron
// finds it stale and schedules the page again from the saved cursor. After
// MAX_ATTEMPTS tries in a row at one page the run stops as "failed", keeping
// its cursor. A done or failed run stays as it is, so it never starts twice.
// While the backend's scheduled jobs run late (lib/optionalWork), it waits.
//
// staffTotals shows codecast staff the totals (/admin/daemon-logs?tab=backfills);
// it reads the row and starts nothing.
import { getAuthUserId } from "@convex-dev/auth/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, query } from "./functions";
import { backfillPage } from "./decisionTeamBackfill";
import { searchBackfillPage } from "./decisionSearchBackfill";
import { skipsOptionalWork } from "./lib/optionalWork";
import { isStaff } from "./lib/staff";

/** The only value either step is ever called with. */
const DRY_RUN = true;
export const RUN_NAME = "ct-119743 dry run";
// Each row reads its session, a busy row: small pages keep a mutation clear of conflicts and the read limit.
export const TEAM_PAGE = 50;
export const SEARCH_PAGE = 50;
/** Between pages, so the run never takes a burst of production's capacity. */
export const PAGE_GAP_MS = 2_000;
/** A running row untouched this long lost its page chain; the cron schedules the page again. */
export const STALE_MS = 5 * 60_000;
/** The page counts are a floor: a page is found only through a stamped card that still names it (decisionTeamBackfill pageChanges). */
export const PAGES_NOTE = "pages named by no stamped card are not counted";
/** Tries at one page before the run stops as failed. */
export const MAX_ATTEMPTS = 5;

type Run = Doc<"decision_backfill_runs">;
type Counts = Record<string, number>;

/** A page's counts, nested ones flattened ("pageOpens_set": a stored field name holds no dot), added to the totals so far. */
function add(into: Counts, page: Record<string, unknown>, keys: readonly string[]): Counts {
  const flat: Counts = {};
  for (const [k, value] of Object.entries(page)) {
    if (typeof value === "number") flat[k] = value;
    else if (value && typeof value === "object") for (const [sub, n] of Object.entries(value)) if (typeof n === "number") flat[`${k}_${sub}`] = n;
  }
  return Object.fromEntries(keys.map((k) => [k, (into[k] ?? 0) + (flat[k] ?? 0)]));
}

const KINDS = ["set", "changed", "cleared"] as const;
const TEAM_KEYS = [
  "scanned", "stamped", ...KINDS, "priority", "team", "personal",
  ...KINDS.map((k) => `pageOpens_${k}`), ...KINDS.map((k) => `pageCloses_${k}`), "pageCardsPrivate", "pagesUnread",
] as const;
const SEARCH_KEYS = ["scanned", "inserted", "replaced", "deleted", "noTeam"] as const;

/**
 * Whether the search step's counts would come out differently after the team write. The team write goes through the
 * wrapped db (./functions), where team_id is one of the fields a decision's search row derives from
 * (lib/decisionParkWake DERIVED_FROM), so the write itself brings the search row of every decision it touches into
 * step: up to `moved` rows inserted by the team write, and up to `moved` fewer for the search step afterwards.
 */
export function searchAfterTeamWrite(team: Counts): string {
  const moved = (team.set ?? 0) + (team.changed ?? 0) + (team.cleared ?? 0);
  return moved === 0
    ? "same: the team write would change no decision's team_id, so these counts stand after it"
    : `would differ: the team write changes the team_id of ${moved} answered decisions and so writes their search rows itself (up to ${moved} inserted by the team write); afterwards this step would insert up to ${moved} fewer, and replaced would not grow`;
}

/** The cron: start the run once, and pick up a page chain that died. */
export const tend = internalMutation({
  args: {},
  handler: async (ctx): Promise<string> => {
    const backfill: Run | null = await ctx.db.query("decision_backfill_runs").withIndex("by_name", (q) => q.eq("name", RUN_NAME)).first();
    const now = Date.now();
    if (backfill?.status === "done" || backfill?.status === "failed") return backfill.status;
    if (await skipsOptionalWork(ctx)) return "waiting: scheduled jobs run late";
    if (!backfill) {
      const id = await ctx.db.insert("decision_backfill_runs", { name: RUN_NAME, step: "team", status: "running", attempts: 1, team: {}, search: {}, started_at: now, updated_at: now });
      await ctx.scheduler.runAfter(0, internal.decisionBackfillJob.page, { run: id });
      console.log(JSON.stringify({ decisionBackfillJob: "started", dryRun: DRY_RUN }));
      return "started";
    }
    if (now - backfill.updated_at < STALE_MS) return "running";
    const attempts = (backfill.attempts ?? 0) + 1;
    if (attempts > MAX_ATTEMPTS) {
      await ctx.db.patch(backfill._id, { status: "failed", updated_at: now, finished_at: now });
      console.log(JSON.stringify({ decisionBackfillJob: "failed", step: backfill.step, attempts: MAX_ATTEMPTS }));
      return "failed";
    }
    await ctx.db.patch(backfill._id, { attempts, updated_at: now });
    await ctx.scheduler.runAfter(0, internal.decisionBackfillJob.page, { run: backfill._id });
    console.log(JSON.stringify({ decisionBackfillJob: "resumed", step: backfill.step }));
    return "resumed";
  },
});

/** One page of the step the run is on: its counts added to the totals, the next page scheduled or the step closed. */
export const page = internalMutation({
  args: { run: v.id("decision_backfill_runs") },
  handler: async (ctx, args): Promise<void> => {
    const backfill: Run | null = await ctx.db.get(args.run);
    if (!backfill || backfill.status !== "running") return;
    const now = Date.now();
    if (backfill.step === "team") {
      const got = await backfillPage(ctx, { dryRun: DRY_RUN, status: "answered", since: 0, cursor: backfill.cursor ?? null, numItems: TEAM_PAGE });
      const team = add(backfill.team, got, TEAM_KEYS);
      if (!got.done) {
        await ctx.db.patch(backfill._id, { team, cursor: got.cursor, attempts: 0, updated_at: now });
        await ctx.scheduler.runAfter(PAGE_GAP_MS, internal.decisionBackfillJob.page, { run: backfill._id });
        return;
      }
      await ctx.db.patch(backfill._id, { team, step: "search", cursor: undefined, attempts: 0, updated_at: now });
      console.log(JSON.stringify({ decisionTeamBackfill: { dryRun: DRY_RUN, status: "answered", since: 0, ...team, pagesNote: PAGES_NOTE } }));
      await ctx.scheduler.runAfter(PAGE_GAP_MS, internal.decisionBackfillJob.page, { run: backfill._id });
      return;
    }
    const got = await searchBackfillPage(ctx, { dryRun: DRY_RUN, cursor: backfill.cursor ?? null, numItems: SEARCH_PAGE });
    const search = add(backfill.search, got, SEARCH_KEYS);
    if (!got.done) {
      await ctx.db.patch(backfill._id, { search, cursor: got.cursor, attempts: 0, updated_at: now });
      await ctx.scheduler.runAfter(PAGE_GAP_MS, internal.decisionBackfillJob.page, { run: backfill._id });
      return;
    }
    await ctx.db.patch(backfill._id, { search, status: "done", cursor: undefined, attempts: 0, updated_at: now, finished_at: now });
    console.log(JSON.stringify({ decisionSearchBackfill: { dryRun: DRY_RUN, ...search, afterTeamWrite: searchAfterTeamWrite(backfill.team) } }));
  },
});

export type BackfillTotals = Pick<Run, "name" | "status" | "step" | "attempts" | "team" | "search" | "started_at" | "updated_at" | "finished_at">;

/** The run's totals for codecast staff, with no cursor and no id; `run` is null before it starts. Null for everyone else. */
export const staffTotals = query({
  args: {},
  handler: async (ctx): Promise<{ run: BackfillTotals | null; pagesNote: string } | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId || !isStaff(await ctx.db.get(userId))) return null;
    const row: Run | null = await ctx.db.query("decision_backfill_runs").withIndex("by_name", (q) => q.eq("name", RUN_NAME)).first();
    if (!row) return { run: null, pagesNote: PAGES_NOTE };
    const { name, status, step, attempts, team, search, started_at, updated_at, finished_at } = row;
    return { run: { name, status, step, attempts, team, search, started_at, updated_at, finished_at }, pagesNote: PAGES_NOTE };
  },
});
