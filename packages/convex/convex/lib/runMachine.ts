import type { Id } from "../_generated/dataModel";
import { resolveOwnerDevice } from "./startQueue";
import { refuseNewWorkOn } from "./recordsMachine";
import { findConversationByAnyRef } from "../conversationSessionLookup";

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
  const device = opts.device ?? (await runCheckoutDevice(ctx, userId, runId));
  // The sticky checkout owner can be reserved even when other machines are open.
  // Check the resolved destination for new work; an existing run may continue there.
  if (!opts.existingRun) await refuseNewWorkOn(ctx, userId, device);
  await ctx.db.insert("daemon_commands", {
    user_id: userId,
    command: "run_workflow",
    args: JSON.stringify({ workflow_run_id: runId, ...(opts.slug ? { workflow_slug: opts.slug } : {}) }),
    ...(device ? { target_device_id: device } : {}),
    created_at: opts.now ?? Date.now(),
  });
}

async function runCheckoutDevice(ctx: Ctx, userId: Id<"users">, runId: Id<"workflow_runs">): Promise<string | undefined> {
  const run = await ctx.db.get(runId);
  if (!run?.project_path) return undefined;
  return checkoutDevice(ctx, userId, run.project_path, run.spawner_conversation_id ? await ctx.db.get(run.spawner_conversation_id) : null);
}

/** The machine of `userId` a run in `folder` that `spawner` starts goes to, when none is named for it. */
export async function checkoutDevice(ctx: Ctx, userId: Id<"users">, folder: string, spawner: { project_path?: string; git_root?: string; owner_device_id?: string } | null): Promise<string | undefined> {
  return (await resolveOwnerDevice(ctx, userId, {
    projectPath: folder,
    gitRoot: spawner?.project_path === folder ? spawner?.git_root : undefined,
    ownerDeviceId: spawner?.owner_device_id ?? null,
  })) ?? undefined;
}
