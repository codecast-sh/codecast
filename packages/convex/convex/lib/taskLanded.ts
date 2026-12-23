// Where a task's work landed on its repository's default branch: the newest
// commit there that names the task (schema tasks.landed). Most fixes reach a
// product's main as a commit or a hand merge the line never runs, so this is
// what tells the line a fix it built and a person approved is merged.

import type { Id } from "../_generated/dataModel";
import { holdingDecisionFor, liveRun, moveTaskStatus } from "../tasks";
import { commitUrl } from "./gitRefs";
import { approvedLandingSince, changeStands } from "./unlandedChange";

export type Landed = { sha: string; at: number; url: string; repository: string; branch: string };

/** Stamp each task with this commit when it is newer than what the task holds. */
export async function recordLanded(ctx: any, taskIds: ReadonlyArray<Id<"tasks">>, commit: { sha: string; at: number; repository: string; branch: string }): Promise<number> {
  let stamped = 0;
  for (const id of new Set(taskIds)) {
    const task = await ctx.db.get(id);
    if (!task || (task.landed && task.landed.at >= commit.at)) continue;
    const landed: Landed = { ...commit, url: commitUrl(commit.repository, commit.sha) };
    await ctx.db.patch(id, { landed });
    // An approve an earlier landing already used is not this one's.
    if (!((task.landed?.at ?? 0) > (task.review_verdict?.at ?? 0))) await closeApprovedLanded(ctx, id, task.user_id, commit.at);
    stamped++;
  }
  return stamped;
}

/**
 * Closes a task whose review approved its change before it landed (lib/unlandedChange kept it in review), once the
 * landing is on record. `from` is when the landing being closed on could first have come: its own time, or its run's
 * start. A live run closes its own task, after the stations that follow its landing.
 */
export async function closeApprovedLanded(ctx: any, taskId: Id<"tasks">, actorUserId: Id<"users">, from: number, now = Date.now()): Promise<boolean> {
  const task = await ctx.db.get(taskId);
  if (task?.status !== "in_review" || task.review_verdict?.verdict !== "approve" || (await liveRun(ctx, task))) return false;
  // A person still being asked about the task moves it by their answer.
  if ((await holdingDecisionFor(ctx, task, "done")) || (await changeStands(ctx, task)) !== "landed") return false;
  if (!(await approvedLandingSince(ctx, task, task.review_verdict.at, from))) return false;
  return moveTaskStatus(ctx, task, "done", { actorUserId, now });
}
