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

// The machine that took the run's latest run_workflow command (or that it was
// addressed to). The command rows are kept (users.ts), and are read the way
// failStrandedPendingRuns reads them: executed since the run was created.
async function machineSentTo(ctx: Ctx, run: any): Promise<string | undefined> {
  const commands = await ctx.db.query("daemon_commands")
    .withIndex("by_user_pending", (q: any) => q.eq("user_id", run.user_id).gte("executed_at", run.created_at))
    .take(500);
  const forRun = commands.filter((c: any) => {
    if (c.command !== "run_workflow" || !c.args) return false;
    try { return String(JSON.parse(c.args).workflow_run_id) === String(run._id); } catch { return false; }
  }).sort((a: any, b: any) => b.created_at - a.created_at);
  for (const c of forRun) {
    const device = c.claimed_device ?? c.target_device_id;
    if (device) return device;
  }
  return undefined;
}
