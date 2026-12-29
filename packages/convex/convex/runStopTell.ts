// What a run that stopped says to the session behind it: one stopped on the server (workflow_runs.cancelCore), and one
// that failed with nobody told (tellFailed).

import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";
import { LIVE_RUN_STATUSES, runParksSpawner } from "./lib/parkedWake";
import { changeSessionOf } from "./lib/taskOwner";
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
    const text = `${name.replace(/^the /, "The ")} stopped: ${args.reason.replace(/^Stopped:\s*/, "").replace(/\.$/, "")}. Nothing more is waiting on this session for it.`;
    // A send refused leaves the stop as it is.
    await tellSpawner(ctx, run, spawner, { name, text, clientId: `run:${run._id}:end:stopped` });
  },
});

/** How long a failed run's own runner has to tell its session before the server does. */
export const FAILED_TELL_MS = 60_000;

/** Every failed run reaches a session: scheduled wherever a run is reported failed (flowStops.followUpFailure). */
export const scheduleFailedTell = (ctx: { scheduler: any }, run: Id<"workflow_runs">, at: number) =>
  ctx.scheduler.runAfter(FAILED_TELL_MS, internal.runStopTell.tellFailed, { run, at });

/** The sessions a failure may go to, in order: the one whose change it is, the one that started the run, the one at work on its task. */
async function sessionsBehind(ctx: { db: any }, run: Doc<"workflow_runs">, task: Doc<"tasks"> | null): Promise<Doc<"conversations">[]> {
  const subject = run.subject_conversation_id ? await ctx.db.get(run.subject_conversation_id) : null;
  // A role's line looks after its own runs: only the change's own session hears of one.
  const holder = task && !run.org_role_id && !run.spawner_stand_in ? await changeSessionOf(ctx, task, []) : null;
  const found = [subject, await spawnerToTell(ctx, run), holder].filter((c) => c && !c.inbox_killed_at) as Doc<"conversations">[];
  return found.filter((c, i) => found.findIndex((d) => d._id === c._id) === i);
}

/**
 * A run that failed at `at` wakes the session behind it, unless its runner already has (both sign `run:<id>:end:`). A
 * runner that never got going tells nobody: ct-121758 failed at its start on 2026-12-29 and its session slept on.
 * Silent when the run goes on (resumed, or due to resume itself) or a newer run carries the same task.
 */
export const tellFailed = internalMutation({
  args: { run: v.id("workflow_runs"), at: v.number() },
  handler: async (ctx, args): Promise<boolean> => {
    const run: Doc<"workflow_runs"> | null = await ctx.db.get(args.run);
    if (!run || run.status !== "failed" || run.run_kind === "workflow" || run.resume_queued) return false;
    if (run.machine_tries && !run.machine_tries.gave_up && run.machine_tries.at >= args.at) return false;
    const task = run.task_id ? await ctx.db.get(run.task_id) : null;
    if (task) {
      const others = await ctx.db.query("workflow_runs").withIndex("by_task", (q) => q.eq("task_id", task._id)).order("desc").take(5);
      if (others.some((r) => r._id !== run._id && r.created_at > run.created_at)) return false;
    }
    const sessions = await sessionsBehind(ctx, run, task);
    const ended = `run:${run._id}:end:`;
    for (const s of sessions) {
      const said = await ctx.db.query("pending_messages").withIndex("by_conversation_client_id", (q) => q.eq("conversation_id", s._id).gte("client_id", ended).lt("client_id", `${ended}~`)).collect();
      if (said.some((m) => m.created_at >= args.at)) return false;
    }
    const name = await runNameOf(ctx, run, task);
    const why = (run.fail_reason ?? "").trim() || "it gave no reason";
    const where = !run.current_node_id || run.current_node_id === "start" ? "could not start" : "stopped";
    const again = `cast flow run${task?.short_id ? ` --task ${task.short_id}` : ""}`;
    const text = `${name.replace(/^the /, "The ")} ${where}, so the change is not on its way any more: ${why.slice(0, 1500)}\n\nFix what it names if that is yours, then start it again with \`${again}\`. If the cause is a machine and not your change, just start it again.`;
    for (const s of sessions) if (await tellSpawner(ctx, run, s, { name, text, clientId: `${ended}failed:${args.at}` })) return true;
    return false;
  },
});
