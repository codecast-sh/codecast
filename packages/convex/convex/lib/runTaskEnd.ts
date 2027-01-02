// What a run's end does to its task (docs/architecture/the-line-end-to-end.md LE16, changes.md CH8).
import { isLineRun, lineRunOutcome, mergeLeft } from "@codecast/shared/contracts/changeCard";
import { handedUnmerged } from "@codecast/shared/contracts/mergeOff";
import { isTerminalTaskStatus } from "@codecast/shared/tasks";
import { noticeChangeShipped } from "../lineNotices";
import { moveTaskStatus } from "../tasks";
import { liveRunsOfTask, taskStillOf } from "./changeTasks";
import { releaseEndedRun } from "./runHold";
import { settleWorkOf } from "./taskChanges";
import { closeApprovedLanded } from "./taskLanded";
import { patchTask } from "./taskWrite";
import { approveHeld, ownChangesOfTask } from "./unlandedChange";

type Ctx = { db: any; runMutation?: any };
type RunStatus = "completed" | "failed" | "running";

/**
 * The status a run's end leaves its task in (the-line-end-to-end.md LE16). A status the line already decided stands:
 * done and dropped are never overwritten. A line run that shipped makes the cause done (the watch is the window after
 * done), unless its merge station left the merge to a person: the approved fix is not on the default branch, so it waits
 * in review to land. One that parked returns it to open, to wait for admission. Any other completed run hands work it
 * was still doing to a person (in_progress becomes in_review) and leaves every other status, such as a review reject's
 * open, where its station put it. Null leaves it.
 *
 * Any other graph that completes after its own reviewer approved makes the task done: the approve held the task in
 * review while the run went on (tasks.update), and only the run's own end says the stations after it (Merge, Deploy)
 * passed. A run whose approve still waits for a change off main passes none here (settleRunTask). A run that stops
 * at a stop end (Not merged, Rejected) fails, so it never gets here.
 */
export function runEndStatus(
  taskStatus: string,
  runStatus: RunStatus,
  run: Parameters<typeof lineRunOutcome>[0] & { created_at?: number; current_node_id?: string | null; merge?: { sha?: string | null } | null },
  verdict?: { verdict: string; at: number } | null,
): "done" | "open" | "in_review" | null {
  if (runStatus !== "completed" || isTerminalTaskStatus(taskStatus)) return null;
  // Handed to the role behind it, nothing merged yet: the task waits where it is until the role's merge lands, which
  // closes it if approved (lib/taskLanded); else until that goes live (deployCarries.recordOutsideMerge).
  if (handedUnmerged({ status: runStatus, ...run })) return taskStatus === "in_progress" ? "in_review" : null;
  const end = lineRunOutcome(run)?.kind;
  if (end === "shipped" && !mergeLeft(run ?? {})) return "done";
  if (end === "parked") return taskStatus === "in_progress" ? "open" : null;
  if (!isLineRun(run) && verdict?.verdict === "approve" && verdict.at >= (run?.created_at ?? 0)) return "done";
  return taskStatus === "in_progress" ? "in_review" : null;
}

/** A run ended: its task's status through the one status path, the ship notice, and an open problem let go (lib/runHold.ts). */
export async function settleRunTask(ctx: Ctx, run: any, runStatus: RunStatus, failReason: string | undefined, now: number) {
  const task = await ctx.db.get(run.task_id);
  if (!task) return;
  // The task has left its change, or has other readers (CH11): why the run stopped, and that it shipped, are its change's readers' alone.
  if (!(await taskStillOf(ctx, run))) {
    if (runStatus === "completed") await releaseEndedRun(ctx, task._id, now, { ...run, status: runStatus });
    return;
  }
  // A task with changes closes by them alone (settleTask, asked first): a run's end only blocks it or hands it to a
  // person, and not while another run of its work goes on.
  const byChanges = !task.cause && (!!run.change_id || (await ownChangesOfTask(ctx, task)).length > 0);
  const others = byChanges && (await liveRunsOfTask(ctx, task._id)).some((r) => String(r._id) !== String(run._id));
  if (runStatus === "failed") {
    // A closed problem is not blocked: its run was ended by the close (a person's drop, a merge), which stands.
    if (!isTerminalTaskStatus(task.status) && !others) await patchTask(ctx, task, { execution_status: "blocked", ...(failReason ? { execution_concerns: failReason } : {}), updated_at: now });
    return;
  }
  const verdict = byChanges || (task.review_verdict && (await approveHeld(ctx as any, task, run))) ? null : task.review_verdict;
  const ended = runEndStatus(task.status, runStatus, run, verdict);
  const next = others ? null : byChanges && ended === "done" ? (task.status === "in_progress" ? "in_review" : null) : ended;
  // An approved fix whose merge was left to a person is not live, so the watch its graph's watch station started has
  // nothing to watch: a quiet one would close the problem as resolved, and a new report would reopen it.
  const unwatch = runStatus === "completed" && mergeLeft(run) && task.watch_until !== undefined ? { watch_from: undefined, watch_until: undefined } : null;
  if (!next) {
    if (unwatch && !isTerminalTaskStatus(task.status)) await patchTask(ctx, task, { ...unwatch, updated_at: now });
    if (runStatus === "completed" && !byChanges) await closeApprovedLanded(ctx, task._id, run.user_id, now);
  } else {
    const end = lineRunOutcome(run);
    await moveTaskStatus(ctx, task, next, { actorUserId: run.user_id, now, runEnd: { ...run, status: runStatus }, ...(next === "done" && end ? { closedAt: end.at } : {}), ...(unwatch ? { extra: unwatch } : {}) });
    if (next === "done" && end?.kind === "shipped") await noticeChangeShipped(ctx, task, run, task.watch_until);
  }
  if (runStatus === "completed") await releaseEndedRun(ctx, task._id, now, { ...run, status: runStatus });
}

/** A run ended, however it did: what its change's task and its own learn. The row is already written as ended. */
export async function settleRunWork(ctx: Ctx, run: any, runStatus: RunStatus, failReason: string | undefined, now: number): Promise<void> {
  if (runStatus !== "running") {
    const moved = await settleWorkOf(ctx, run, now);
    const task = moved && runStatus === "completed" && lineRunOutcome(run)?.kind === "shipped" ? await taskStillOf(ctx, run) : null;
    if (task?.status === "done") await noticeChangeShipped(ctx, task, run, task.watch_until);
  }
  if (run.task_id) await settleRunTask(ctx, run, runStatus, failReason, now);
}
