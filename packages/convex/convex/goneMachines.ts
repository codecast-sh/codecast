// A run whose machine went away for good stayed `running` for ever: only that machine's own daemon looks for its dead
// runners (workflow_runs.liveRunsForDevice), and a queued resume waits for a slot on it. On Dec 17 two machines went
// offline and left 15 such runs (ct-117625). This sweep ends them, saying whether each one's branch is on origin, and
// the death takes the path of a checkout that is gone (machineDeaths.noteMachineDeath): a line's run goes back in the
// line's queue for another machine, anything else stops with a blocker its people are told of.
//
// A paused run waits on a person, not a machine, so it is left until its card is answered (it reads running then). So is
// one whose task has a card still open, or a blocker: whoever parked it says when it goes on. A machine kept for its
// records (lib/recordsHold.ts) is not gone however long it is off: its runs wait until the reservation ends.
import { v } from "convex/values";
import { deviceDisplayName, isRecordsReservation } from "@codecast/shared/contracts";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { installationToken } from "./deployDispatch";
import { openDecisions } from "./lib/cardReaders";
import { encodePath, GITHUB, rest } from "./lib/githubRest";
import { runWorkflowOf } from "./lib/runGraph";
import { runMachine } from "./lib/runMachine";
import { isTaskUnblocked } from "./taskWaits";
import { cancelCore } from "./workflow_runs";

const HOUR = 60 * 60_000;
/**
 * How long a machine is unseen before its runs are taken from it. A laptop shut for a weekend or a holiday is not gone:
 * its own daemon resumes its runs when it wakes. A week is past both, and a run that waited a week can wait no longer.
 */
export const GONE_AFTER_MS = 7 * 24 * HOUR;
/** Runs ended in one pass, an hour apart: each may start work elsewhere, so a machine that held many hands them over slowly. */
export const GONE_PER_PASS = 1;
const RUNS_READ = 200;
/** How a gone machine's fail reason ends when what the run made can be fetched by another machine. */
export const BRANCH_ON_ORIGIN = "is on origin";

type Ctx = { db: any };

/** The run's machine and how long it has been unseen, when that is past the bound; null while it may come back. */
async function goneMachine(ctx: Ctx, run: Doc<"workflow_runs">, now: number): Promise<{ name: string; days: number } | null> {
  if (run.run_kind === "workflow" || now - run.updated_at < GONE_AFTER_MS) return null;
  if (run.status !== "running" && !(run.status === "failed" && run.resume_queued)) return null;
  const device = await runMachine(ctx, run);
  if (!device) return null;
  const row = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", run.user_id).eq("device_id", device)).first();
  if (isRecordsReservation(row)) return null;
  const seen = row?.last_seen ?? run.updated_at;
  if (now - seen < GONE_AFTER_MS) return null;
  const task = run.task_id ? await ctx.db.get(run.task_id) : null;
  if (task && (!(await isTaskUnblocked(ctx as any, task)) || (await openDecisions(ctx, "by_task", "task_id", task._id)).length)) return null;
  return { name: row ? deviceDisplayName(row) : device.slice(0, 8), days: Math.floor((now - seen) / (24 * HOUR)) };
}

/** The branch a run works on: the change placed with it, else the one its flow makes for its task (cli runSlug). */
async function branchOf(ctx: Ctx, run: Doc<"workflow_runs">): Promise<string | null> {
  if (run.placed_change?.branch) return run.placed_change.branch;
  const task = run.task_id ? await ctx.db.get(run.task_id) : null;
  const slug = (await runWorkflowOf(ctx, run) as { slug?: string } | null)?.slug ?? run.workflow_name;
  return task?.short_id && slug ? `codecast/${slug}-${task.short_id}` : null;
}

type Gone = { run_id: Id<"workflow_runs">; branch: string | null; repository: string | null; team_id: Id<"teams"> | null };

export const plan = internalQuery({
  args: {},
  handler: async (ctx): Promise<Gone[]> => {
    const now = Date.now();
    const running = await ctx.db.query("workflow_runs").withIndex("by_status", (q) => q.eq("status", "running")).take(RUNS_READ);
    const queued = await ctx.db.query("workflow_runs").withIndex("by_resume_queued", (q) => q.gt("resume_queued.since", 0)).take(RUNS_READ);
    const out: Gone[] = [];
    for (const run of [...running, ...queued].sort((a, b) => a.updated_at - b.updated_at)) {
      if (await goneMachine(ctx, run, now)) out.push({ run_id: run._id, branch: await branchOf(ctx, run), repository: run.repository ?? null, team_id: run.team_id ?? null });
    }
    return out;
  },
});

/** Ends one run, read again: a machine that came back, or a run that moved, is left alone. */
export const end = internalMutation({
  args: { run_id: v.id("workflow_runs"), branch: v.union(v.string(), v.null()), on_origin: v.boolean() },
  handler: async (ctx, args): Promise<boolean> => {
    const now = Date.now();
    const run = await ctx.db.get(args.run_id);
    const gone = run && (await goneMachine(ctx, run, now));
    if (!run || !gone) return false;
    const where = args.on_origin ? `its branch ${args.branch} ${BRANCH_ON_ORIGIN}` : `its work${args.branch ? ` (${args.branch})` : ""} was not found on origin`;
    const reason = `its machine is gone: ${gone.name} has been offline for ${gone.days} days, and ${where}`;
    if (run.status === "failed") await ctx.db.patch(run._id, { resume_queued: undefined, fail_reason: reason, updated_at: now });
    else await cancelCore(ctx, run, now, reason);
    await ctx.scheduler.runAfter(0, internal.machineDeaths.noteMachineDeath, { run_id: run._id });
    return true;
  },
});

export const sweep = internalAction({
  args: {},
  handler: async (ctx): Promise<number> => {
    let ended = 0;
    for (const gone of await ctx.runQuery(internal.goneMachines.plan, {})) {
      if (ended >= GONE_PER_PASS) break;
      let on_origin = false;
      if (gone.branch && gone.repository && gone.team_id) {
        try {
          const auth = await installationToken(ctx, gone.repository, gone.team_id);
          if (!auth) throw new Error("no GitHub App installation reads it");
          on_origin = (await rest(`${GITHUB}/repos/${gone.repository}/git/ref/heads/${encodePath(gone.branch)}`, auth.token)).status === 200;
        } catch (err) {
          // Unread is not absent: the next pass asks again.
          console.warn(`goneMachines: ${gone.repository} ${gone.branch}: ${err instanceof Error ? err.message : err}`);
          continue;
        }
      }
      if (await ctx.runMutation(internal.goneMachines.end, { run_id: gone.run_id, branch: gone.branch, on_origin })) ended++;
    }
    return ended;
  },
});
