// What a run stopped on the server says to the session that started it
// (workflow_runs.cancelCore).

import { v } from "convex/values";
import { sourceTakesSessionChange } from "@codecast/shared/contracts/flowPool";
import type { Doc } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";
import { LIVE_RUN_STATUSES, runParksSpawner } from "./lib/parkedWake";
import { restartsItself } from "./lib/owedRules";
import { runWorkflowOf } from "./lib/runGraph";
import { runNameOf, spawnerToTell, tellSpawner } from "./lib/runSpawnerTell";

/** Whether the session waits on the run, on whatever machine it is (runParksSpawner counts only runs on the session's own). */
const awaited = (run: Doc<"workflow_runs">, spawner: Doc<"conversations">): boolean => runParksSpawner({ ...run, runner_device: undefined }, spawner);

/**
 * Tell the session a run parked (lib/parkedWake "run") that the run stopped on the server. Its runner exits on that
 * stop without a word (runner.ts RunEndedOnServer), so without this nothing wakes the session and its pin goes
 * unverified once the stamp drops (ct-112910). Only a session that was waiting on the run hears it, judged on the run as
 * it stood before the stop (`run`, still live): a paused one with no card out, or one waiting on the session itself, kept
 * nobody waiting. Which machine the run was on changes nothing: its builder waits on it all the same. Which sessions
 * may hear of a run at all is spawnerToTell's rule. The rest is judged after the stop commits (tell below).
 */
export async function tellSpawnerRunStopped(ctx: { db: any; scheduler?: any }, run: any, reason: string): Promise<void> {
  if (run.run_kind === "workflow") return;
  const spawner = await spawnerToTell(ctx, run);
  if (!spawner || !awaited(run, spawner)) return;
  // Every caller is a mutation (cancelCore's narrow Ctx type does not name its scheduler).
  await ctx.scheduler!.runAfter(0, internal.runStopTell.tell, { run: run._id, reason });
}

/** What the stop leaves the session with. A change a session stopped is still owed (owedChanges.ts), so its stop never reads as the end of it. */
async function whatIsLeft(ctx: any, run: Doc<"workflow_runs">): Promise<string> {
  const owed = (run.cancel_then === "requeue" || run.cancel_then === "unsaid") && run.task_id && !run.merge
    && sourceTakesSessionChange((await runWorkflowOf(ctx, run) as { source?: string } | null)?.source);
  if (!owed) return "Nothing more is waiting on this session for it.";
  return restartsItself({ then: run.cancel_then, restarts: run.owed?.restarts })
    ? "It starts again by itself on the same machine once that can take it."
    : "Its change still has to ship: start it again when what stopped it is settled.";
}

/**
 * The tell, once the stop's transaction has committed: a caller that restarts the run (lineTrial rerunFromMainCore
 * cancels, then queues its replacement) has inserted the new run by now. A session with another live run for the same
 * task hears nothing: that run's end is its wake. One for another task says nothing about this one.
 */
export const tell = internalMutation({
  args: { run: v.id("workflow_runs"), reason: v.string() },
  handler: async (ctx, args) => {
    const run: any = await ctx.db.get(args.run);
    const spawner = run && await spawnerToTell(ctx, run);
    if (!spawner) return;
    for (const status of LIVE_RUN_STATUSES) {
      const live: any[] = await ctx.db.query("workflow_runs").withIndex("by_spawner_status", (q: any) => q.eq("spawner_conversation_id", spawner._id).eq("status", status)).take(50);
      if (live.some((r) => String(r._id) !== String(run._id) && String(r.task_id ?? "") === String(run.task_id ?? "") && awaited(r, spawner))) return;
    }
    const task: any = run.task_id ? await ctx.db.get(run.task_id) : null;
    const name = await runNameOf(ctx, run, task);
    const text = `${name.replace(/^the /, "The ")} stopped: ${args.reason.replace(/^Stopped:\s*/, "").replace(/\.$/, "")}. ${await whatIsLeft(ctx, run)}`;
    // A send refused leaves the stop as it is.
    await tellSpawner(ctx, run, spawner, { name, text, clientId: `run:${run._id}:end:stopped` });
  },
});
