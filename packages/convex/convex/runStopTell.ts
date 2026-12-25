// What a run stopped on the server says to the session that started it
// (workflow_runs.cancelCore).

import { readStopNote } from "./lib/personNaming";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { internalMutation } from "./functions";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { runSenderName } from "@codecast/shared/contracts/runSender";
import { enqueuePendingMessage } from "./pendingMessages";
import { distinctShortRef } from "./conversationSessionLookup";
import { runWorkflowOf } from "./lib/runGraph";
import { LIVE_RUN_STATUSES, runParksSpawner } from "./lib/parkedWake";

/** Whether the session waits on the run, on whatever machine it is (runParksSpawner counts only runs on the session's own). */
const awaited = (run: Doc<"workflow_runs">, spawner: Doc<"conversations">): boolean => runParksSpawner({ ...run, runner_device: undefined }, spawner);

/**
 * Tell the session a run parked (lib/parkedWake "run") that the run stopped on the server. Its runner exits on that
 * stop without a word (runner.ts RunEndedOnServer), so without this nothing wakes the session and its pin goes
 * unverified once the stamp drops (ct-112910). Only a session that was waiting on the run hears it, judged on the run as
 * it stood before the stop (`run`, still live): a paused one with no card out, or one waiting on the session itself, kept
 * nobody waiting. Which machine the run was on changes nothing: its builder waits on it all the same. A stand-in spawner (a project lead's standing session) started nothing, a role's run
 * names its role's standing session (orgLine startRoleRun), whose line stops and restarts its runs itself, and a killed
 * session is left alone. The rest is judged after the stop commits (tell below).
 */
export async function tellSpawnerRunStopped(ctx: { db: any; scheduler?: any }, run: any, reason: string): Promise<void> {
  if (!run.spawner_conversation_id || run.spawner_stand_in || run.org_role_id || run.run_kind === "workflow") return;
  const spawner: Doc<"conversations"> | null = await ctx.db.get(run.spawner_conversation_id as Id<"conversations">);
  if (!spawner || spawner.inbox_killed_at || !awaited(run, spawner)) return;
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
    if (!run?.spawner_conversation_id) return;
    const spawner: Doc<"conversations"> | null = await ctx.db.get(run.spawner_conversation_id as Id<"conversations">);
    if (!spawner || spawner.inbox_killed_at) return;
    for (const status of LIVE_RUN_STATUSES) {
      const live: any[] = await ctx.db.query("workflow_runs").withIndex("by_spawner_status", (q: any) => q.eq("spawner_conversation_id", spawner._id).eq("status", status)).take(50);
      if (live.some((r) => String(r._id) !== String(run._id) && String(r.task_id ?? "") === String(run.task_id ?? "") && awaited(r, spawner))) return;
    }
    const task: any = run.task_id ? await ctx.db.get(run.task_id) : null;
    const wf: any = await runWorkflowOf(ctx, run);
    const named = runSenderName(wf?.label || wf?.name || run.workflow_name || "flow", task?.short_id);
    const content = `${named.replace(/^the /, "The ")} stopped: ${readStopNote(args.reason).replace(/^Stopped:\s*/, "").replace(/\.$/, "")}. Nothing more is waiting on this session for it.`;
    const subject: Doc<"conversations"> | null = run.primary_conversation_id ? await ctx.db.get(run.primary_conversation_id as Id<"conversations">) : null;
    const from = subject ? await distinctShortRef(ctx, subject) : "unknown";
    const body = formatSessionMessage(from, content, subject ? {} : { name: named });
    // A send refused (a hosted session the run's owner does not own) leaves the stop as it is.
    await enqueuePendingMessage(ctx, spawner, run.user_id, { content: body, client_id: `run:${run._id}:end:stopped` }).catch(() => {});
  },
});
