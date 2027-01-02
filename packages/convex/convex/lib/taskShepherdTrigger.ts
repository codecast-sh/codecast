// What a session's task shepherd trigger hears of its own writes (lib/agentTaskRows followShepherdTrigger hands it here).
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { TaskCtx } from "./agentTaskRows";

// A session's task shepherd trigger (taskShepherd.ts). What waits lives on the shepherd rows, never on the trigger, so
// whatever happens to it loses nothing: a stood-down or killed trigger turns the shepherd off (a kill's undo turns it back
// on), a pause drops the run it held (what it said is owed again) and a resume starts the chain again. The end
// of a run settles what its message carried, and starts the chain for what waits (what did not
// fit in the message, or came while it ran), so a chain that gave up on a long run leaves nothing with nobody coming.
// Every event names the trigger, and the rows act only if they hold it: a late word about an old trigger turns nothing off.
// These are the writes that reach it: every patch of a trigger goes through patchTask (agentTaskRows), a claim (agentTasks
// claimNext), a run's end (completed or retried: the running status going back), a stale lease's reclaim, a pause and
// resume (agentTasks applyPause/applyResume) and a cancel or kill. orgHandoff's raw cancel of scheduled or paused role
// triggers is the one write that does not pass here, and a shepherd trigger belongs to a session, never to a role.
export async function followTaskShepherdTrigger(ctx: TaskCtx, task: Doc<"agent_tasks">, home: Id<"conversations">, status: string, patch: Record<string, any>, spent: (status: string) => boolean): Promise<void> {
  const tell = (mode: "spent" | "killed" | "rearm" | "pause" | "resume" | "ended") => ctx.scheduler?.runAfter(0, (internal as any).taskShepherd.triggerChanged, { conversation_id: home, trigger_id: task._id, mode });
  const [wasSpent, isSpent] = [spent(task.status), spent(status)];
  if (!wasSpent && isSpent) await tell(!!patch.canceled_on_kill_at && !task.canceled_on_kill_at ? "killed" : "spent");
  else if (wasSpent && !isSpent && task.canceled_on_kill_at) await tell("rearm");
  else if (task.status !== "paused" && status === "paused") {
    await tell("pause");
    if (task.run_at != null) await ctx.db.patch(task._id, { run_at: undefined });
  } else if (task.status === "paused" && status === "scheduled") await tell("resume");
  else if (task.status === "running" && status !== "running" && !isSpent) await tell("ended");
}
