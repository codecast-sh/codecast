import { deviceDisplayName, isRecordsReservation } from "@codecast/shared/contracts";
import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { findConversationByAnyRef } from "../conversationSessionLookup";
import { ownDevice } from "./ownDevice";

type Ctx = { db: any };

// The machine a run is resumed on: the one whose runner drove it; else the one
// its run_workflow command went to, for a run whose runner never claimed it (its
// pane died before the runner started, and the run failed "No runner started
// it"); else (a run from before runners named their machine) the one its last
// station ran on, since an isolated station's worktree lives there.
export async function runMachine(ctx: Ctx, run: any): Promise<string | undefined> {
  if (run.runner_device) return run.runner_device;
  const sent = await machineSentTo(ctx, run);
  if (sent) return sent;
  const withSession = [...(run.node_statuses ?? [])].reverse().find((n: any) => n.session_id);
  if (!withSession) return undefined;
  const conv = await findConversationByAnyRef(ctx, withSession.session_id, run.user_id);
  return (conv as any)?.owner_device_id ?? undefined;
}

/** The machine a run is on or on its way to: also the one its command waits for, which reads the run before the command is marked done. */
export async function machineToRun(ctx: Ctx, run: any): Promise<string | undefined> {
  const at = await runMachine(ctx, run);
  if (at) return at;
  const waiting = await ctx.db.query("daemon_commands").withIndex("by_user_pending", (q: any) => q.eq("user_id", run.user_id).eq("executed_at", undefined)).order("desc").take(100);
  const sent = waiting.find((c: any) => c.command === "run_workflow" && c.args?.includes(`"${run._id}"`));
  return sent?.claimed_device ?? sent?.target_device_id;
}

/**
 * Why a stopped run is not started again on `machine`, or null when it may be: the machine is kept for its records
 * (isRecordsReservation). A failed run holds nothing going on there, so taking it up again is new work.
 */
export async function keptForRecords(ctx: Ctx, userId: Id<"users">, machine: string): Promise<string | null> {
  const device = await ownDevice(ctx, userId, machine);
  // The sweep asks this of every queued run, so a machine that never reported a name is named by its id.
  return isRecordsReservation(device) ? `${device.label ? deviceDisplayName(device) : machine} is kept for its records (${device.reserved_for.trim()}) and starts no stopped run again` : null;
}

/** Resolve a resume's machine before any write, including a check-only reask. Stopped runs
 * start no new work on records machines; a live run may continue. Only reask requires a machine. */
export async function resumeRunMachine(ctx: Ctx, run: any, stopped: boolean, required = false): Promise<string | undefined> {
  const machine = await runMachine(ctx, run);
  if (!machine && required) throw new ConvexError("The run names no machine to pick it up");
  const kept = machine && stopped ? await keptForRecords(ctx, run.user_id, machine) : null;
  if (kept) throw new ConvexError(kept);
  return machine;
}

/**
 * A run's run_workflow commands executed since `since`, newest first. The command rows are kept (users.ts); a run's
 * command is queued with it, so it executes after the run was created (or after the resume that made a new attempt).
 * failStrandedPendingRuns and machineSentTo read them through this one scan.
 */
export async function runWorkflowCommandsSince(ctx: Ctx, userId: unknown, runId: unknown, since: number): Promise<any[]> {
  const commands = await ctx.db.query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", userId).gte("executed_at", since))
    .take(500);
  return commands.filter((c: any) => {
    if (c.command !== "run_workflow" || !c.args) return false;
    try { return String(JSON.parse(c.args).workflow_run_id) === String(runId); } catch { return false; }
  }).sort((a: any, b: any) => b.created_at - a.created_at);
}

// The machine that took the run's latest run_workflow command (or that it was addressed to).
async function machineSentTo(ctx: Ctx, run: any): Promise<string | undefined> {
  for (const c of await runWorkflowCommandsSince(ctx, run.user_id, run._id, run.created_at)) {
    const device = c.claimed_device ?? c.target_device_id;
    if (device) return device;
  }
  return undefined;
}
