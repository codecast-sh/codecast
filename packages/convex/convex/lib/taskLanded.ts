// Where a task's work landed on its repository's default branch: the newest
// commit there that names the task (schema tasks.landed). Most fixes reach a
// product's main as a commit or a hand merge the line never runs, so this is
// what tells the line a fix it built and a person approved is merged.

import type { Id } from "../_generated/dataModel";
import { holdingDecisionFor, liveRun, moveTaskStatus } from "../tasks";
import { commitUrl } from "./gitRefs";
import { changeStands, type GitWork, ownChange, ownLandedAt, rebasedPush, recentRunsOf } from "./unlandedChange";

export type Landed = { sha: string; at: number; url: string; repository: string; branch: string; own_at?: number };

/**
 * Stamp each task with this commit when it is newer than what the task holds. `work` is the commit or pull request that
 * landed: when it is the task's own change (ownChange), `own_at` moves with it and a held approve closes the task. A
 * commit that only mentions the task keeps `own_at` where it was; with `ownOnly` it stamps nothing.
 */
export async function recordLanded(ctx: any, taskIds: ReadonlyArray<Id<"tasks">>, commit: { sha: string; at: number; repository: string; branch: string }, work: GitWork, opts: { ownOnly?: boolean } = {}): Promise<number> {
  let stamped = 0;
  for (const id of new Set(taskIds)) {
    const task = await ctx.db.get(id);
    if (!task) continue;
    const runs = await recentRunsOf(ctx, task);
    const own = ownChange(task, runs, { repository: commit.repository, ...work, sha: commit.sha }) || (await rebasedPush(ctx, task, runs, work.message, commit.branch));
    const newest = !task.landed || task.landed.at < commit.at;
    // Commits of one push share a time: a mention stamped first does not hide the task's own commit beside it.
    if (own ? ownLandedAt(task) >= commit.at : opts.ownOnly || !newest) continue;
    const stamp = newest || commit.at === task.landed.at ? { ...commit, url: commitUrl(commit.repository, commit.sha) } : task.landed;
    const landed: Landed = { ...stamp, own_at: own ? commit.at : ownLandedAt(task) };
    await ctx.db.patch(id, { landed });
    if (own) await closeApprovedLanded(ctx, id, task.user_id);
    stamped++;
  }
  return stamped;
}

/**
 * Closes a task whose approve waits for its change to land (tasks.update marks it `waits`), once the landing is on
 * record. A live run closes its own task, after the stations that follow its landing.
 */
export async function closeApprovedLanded(ctx: any, taskId: Id<"tasks">, actorUserId: Id<"users">, now = Date.now(), released = false): Promise<boolean> {
  const task = await ctx.db.get(taskId);
  if (task?.status !== "in_review" || task.review_verdict?.verdict !== "approve" || !task.review_verdict.waits || (await liveRun(ctx, task))) return false;
  // A person still being asked about the task moves it by their answer.
  if (await holdingDecisionFor(ctx, task, "done")) return false;
  const stands = await changeStands(ctx, task);
  if (stands !== "landed" && !(released && stands === null)) return false;
  return moveTaskStatus(ctx, task, "done", { actorUserId, now });
}

/**
 * A pull request linked to these tasks merged into the default branch, so it holds none of them any longer. One it only
 * cites closes on its approve if nothing else of it is off main, as it would have with no pull request open.
 */
export async function releaseHeld(ctx: any, taskIds: ReadonlyArray<Id<"tasks">>): Promise<void> {
  for (const id of new Set(taskIds)) {
    const task = await ctx.db.get(id);
    if (task) await closeApprovedLanded(ctx, id, task.user_id, Date.now(), true);
  }
}
