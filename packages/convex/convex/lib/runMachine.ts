import { DAEMON_COMMAND_TTL_MS, deviceDisplayName, isRecordsReservation } from "@codecast/shared/contracts";
import { ConvexError } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { RUNNER_LEFT, runnerLeft } from "./access";
import { liveRunOfSession } from "./parkedWake";
import { resolveOwnerDevice } from "./startQueue";
import { refuseNewWorkOn } from "./recordsMachine";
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

/** The machine the live run whose session is `parentId` runs on, or undefined: no such run, or it has ended. */
export async function liveRunMachineOf(ctx: Ctx, parentId: Id<"conversations"> | undefined): Promise<string | undefined> {
  const run = await liveRunOfSession(ctx, parentId);
  return run ? runMachine(ctx, run) : undefined;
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

/** How long after a run was placed its order is looked for, on a run from before it kept its own: well past the order's limit. */
const ORDER_CLOSES_MS = 6 * DAEMON_COMMAND_TTL_MS;

/**
 * A run's run_workflow commands executed since `since`, newest first: its newest order, which the run keeps. One from
 * before it did is searched for among every machine's, by command: the first 500 of any kind were a few minutes' worth,
 * so an order that expired was never found and its run stood for hours (chg-258, 2027-01-02).
 * failStrandedPendingRuns, leaveUntaken and machineSentTo read them through this.
 */
export async function runWorkflowCommandsSince(ctx: Ctx, run: any, since: number): Promise<any[]> {
  if (run.start_order) {
    const order = await ctx.db.get(run.start_order);
    return order?.executed_at >= since ? [order] : [];
  }
  const commands = await ctx.db.query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", run.user_id).gte("executed_at", since).lte("executed_at", since + ORDER_CLOSES_MS))
    .filter((q: any) => q.eq(q.field("command"), "run_workflow"))
    .take(500);
  return commands.filter((c: any) => {
    if (!c.args) return false;
    try { return String(JSON.parse(c.args).workflow_run_id) === String(run._id); } catch { return false; }
  }).sort((a: any, b: any) => b.created_at - a.created_at);
}

// The machine that took the run's latest run_workflow command (or that it was addressed to).
async function machineSentTo(ctx: Ctx, run: any): Promise<string | undefined> {
  for (const c of await runWorkflowCommandsSince(ctx, run, run.created_at)) {
    const device = c.claimed_device ?? c.target_device_id;
    if (device) return device;
  }
  return undefined;
}

// Hand a run to a daemon of its owner, which executes it in tmux with
// `cast workflow run-daemon` (daemon.ts run_workflow). `device` pins it to
// one machine (the one that asked, for `cast workflow run --detach`); without
// it the run goes to the machine that holds its checkout, picked the way a
// session start is (deviceRouting.pickOwnerDevice, the spawner's machine as
// the sticky owner). Left to whichever daemon polled first, a cloud host took
// a role's run on a laptop folder it does not have, and every isolated
// station it spawned was parked on itself and prepared from the laptop's
// shared tree (Union's Prove failures, 2026-10-14). `slug` names a shipped
// template for a run with no workflows row (orgLine.startLineRun).
export async function queueRunOnDaemon(
  ctx: Ctx,
  userId: Id<"users">,
  runId: Id<"workflow_runs">,
  opts: { slug?: string; device?: string; now?: number; existingRun?: boolean } = {},
): Promise<void> {
  const run = await ctx.db.get(runId);
  if (await runnerLeft(ctx, run)) throw new ConvexError(RUNNER_LEFT);
  const device = opts.device ?? (run ? await checkoutDevice(ctx, userId, run) : undefined);
  // The sticky checkout owner can be reserved even when other machines are open.
  // Check the resolved destination for new work; an existing run may continue there.
  if (!opts.existingRun) await refuseNewWorkOn(ctx, userId, device);
  const start_order = await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "run_workflow",
    args: JSON.stringify({ workflow_run_id: runId, ...(opts.slug ? { workflow_slug: opts.slug } : {}) }),
    ...(device ? { target_device_id: device } : {}),
    created_at: opts.now ?? Date.now(),
  });
  if (run) await ctx.db.patch(runId, { start_order });
}

/** The machine that holds a run's checkout, asked before the run is made too: what it knows of changes decides whether it may have one. */
export async function checkoutDevice(ctx: Ctx, userId: Id<"users">, run: { project_path?: string; spawner_conversation_id?: Id<"conversations"> }): Promise<string | undefined> {
  if (!run.project_path) return undefined;
  const spawner = run.spawner_conversation_id ? await ctx.db.get(run.spawner_conversation_id) : null;
  return (await resolveOwnerDevice(ctx, userId, {
    projectPath: run.project_path,
    gitRoot: spawner?.project_path === run.project_path ? spawner?.git_root : undefined,
    ownerDeviceId: spawner?.owner_device_id ?? null,
  })) ?? undefined;
}
