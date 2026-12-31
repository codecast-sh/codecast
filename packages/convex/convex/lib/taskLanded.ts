// Where a task's work landed on its repository's default branch: the newest
// commit there that names the task (schema tasks.landed). Most fixes reach a
// product's main as a commit or a hand merge the line never runs, so this is
// what tells the line a fix it built and a person approved is merged.

import type { Doc, Id } from "../_generated/dataModel";
import { holdingDecisionFor, liveRun, moveTaskStatus } from "../tasks";
import { commitUrl } from "./gitRefs";
import { eventMadeAt, landedBy } from "./lateNews";
import { settleTask } from "./taskChanges";
import { changeStands, type GitWork, ownChange, ownChangesOfTask, ownLandedAt, rebasedPush, recentRunsOf } from "./unlandedChange";

export type Landed = { sha: string; at: number; url: string; repository: string; branch: string; own_at?: number; landed_at?: number };

/**
 * Stamp each task with this commit when it is newer than what the task holds. `work` is the commit or pull request that
 * landed: when it is the task's own change (ownChange), `own_at` moves with it and a held approve closes the task. A
 * commit that only mentions the task keeps `own_at` where it was; with `ownOnly` it stamps nothing. `landed.at` is when
 * we heard, which `cast timeline` reads onward from; `landedAt` is its place among landings (kept as `landed_at`), so an
 * old one heard today does not hide a newer one. `ownAt` is what `own_at` takes, on the clock the task's own pushes are
 * dated by (lib/lateNews), so it does not hide a push made since either. `own` says it is the task's own change outright:
 * a change's record links the two (lib/codeChangeLanded).
 */
export async function recordLanded(ctx: any, taskIds: ReadonlyArray<Id<"tasks">>, commit: { sha: string; at: number; repository: string; branch: string }, work: GitWork, opts: { ownOnly?: boolean; own?: boolean; landedAt?: number; ownAt?: number } = {}): Promise<number> {
  const landedAt = opts.landedAt ?? commit.at;
  const ownAt = opts.ownAt ?? landedAt;
  let stamped = 0;
  for (const id of new Set(taskIds)) {
    const task = await ctx.db.get(id);
    if (!task) continue;
    const runs = await recentRunsOf(ctx, task);
    const own = opts.own || ownChange(task, runs, { repository: commit.repository, ...work, sha: commit.sha }) || (await rebasedPush(ctx, task, runs, work.message, commit.branch));
    const held = task.landed && (task.landed.landed_at ?? task.landed.at);
    const newest = held === undefined || held < landedAt;
    // Commits of one push share a time: a mention stamped first does not hide the task's own commit beside it.
    if (own ? !newest && ownLandedAt(task) >= ownAt : opts.ownOnly || !newest) continue;
    const stamp = newest || landedAt === held ? { ...commit, url: commitUrl(commit.repository, commit.sha), ...(landedAt === commit.at ? {} : { landed_at: landedAt }) } : task.landed;
    const landed: Landed = { ...stamp, own_at: own ? Math.max(ownAt, ownLandedAt(task)) : ownLandedAt(task) };
    await ctx.db.patch(id, { landed });
    if (own) await closeApprovedLanded(ctx, id, task.user_id);
    stamped++;
  }
  return stamped;
}

/**
 * When a pull request's merge landed, against pushes dated by when we heard them. Not when the merge was heard, which
 * can be days late: a push made since would look landed. It covers what the pull request itself brought, its opening and
 * its head, and gives a minute for a push that arrived just after the merge.
 */
export async function mergeLandedAt(ctx: any, pr: Doc<"pull_requests">, head: string | undefined, now: number): Promise<number> {
  if (pr.merged_at == null) return now;
  let at = landedBy(pr.merged_at, now);
  for (const key of [`pr_opened:${pr._id}`, `pr_synchronize:${pr._id}:${head}`, `commit:${head}`]) {
    const event: Doc<"external_events"> | null = await ctx.db.query("external_events").withIndex("by_dedupe_key", (q: any) => q.eq("dedupe_key", key)).first();
    at = Math.max(at, event ? eventMadeAt(event) : 0);
  }
  return Math.min(at, now);
}

/**
 * Closes a task whose approve waits for its change to land (tasks.update marks it `waits`), once the landing is on
 * record. A live run closes its own task, after the stations that follow its landing. A task with changes closes by them
 * (settleTask).
 */
export async function closeApprovedLanded(ctx: any, taskId: Id<"tasks">, actorUserId: Id<"users">, now = Date.now(), released = false): Promise<boolean> {
  const task = await ctx.db.get(taskId);
  if (task && (await ownChangesOfTask(ctx, task)).length) return settleTask(ctx, taskId, now);
  if (task?.status !== "in_review" || task.review_verdict?.verdict !== "approve" || !task.review_verdict.waits || (await liveRun(ctx, task))) return false;
  // A person still being asked about the task moves it by their answer.
  if (await holdingDecisionFor(ctx, task, "done")) return false;
  const stands = await changeStands(ctx, task);
  if (stands !== "landed" && !(released && stands === null)) return false;
  return moveTaskStatus(ctx, task, "done", { actorUserId, now });
}

/**
 * A pull request linked to these tasks closed, or an edit dropped them from it. One nothing holds any longer closes on
 * its approve, as it would have with no pull request open.
 */
export async function releaseHeld(ctx: any, taskIds: ReadonlyArray<Id<"tasks">>): Promise<void> {
  for (const id of new Set(taskIds)) {
    const task = await ctx.db.get(id);
    if (task) await closeApprovedLanded(ctx, id, task.user_id, Date.now(), true);
  }
}
