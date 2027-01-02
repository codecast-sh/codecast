// What a wake prompt lists for one pull request: the comments still waiting for
// an answer, the reviews, and the tasks it may name. Read from the rows when the
// message is built, never from what the webhook said.

import type { Doc, Id } from "../_generated/dataModel";
import { isTaskLinkable } from "./gitRefs";
import { outstandingThreads } from "./prOutstanding";
import { shepherdOwner } from "./prWakeAuthor";
import { tasksOfPull } from "./changeTasks";
import { resolveWorkspaceKey } from "./accessKeys";
import { teamVisibleConvTeam } from "../privacy";

type PR = Doc<"pull_requests">;
type Ctx = { db: any };

/** The rows of one kind a wake reads: anyone may comment on a public pull request, as often as they like. */
export const ROWS_READ = 1000;

/** The newest rows of `table` on this pull request, oldest first, and whether older ones were left unread. */
export async function newestRows<T extends "review_comments" | "reviews">(ctx: Ctx, table: T, prId: Id<"pull_requests">): Promise<{ rows: Doc<T>[]; more: boolean }> {
  const newest: Doc<T>[] = await ctx.db
    .query(table)
    .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", prId))
    .order("desc")
    .take(ROWS_READ + 1);
  return { rows: newest.slice(0, ROWS_READ).reverse(), more: newest.length > ROWS_READ };
}

/**
 * `unreadAt` is when the wake nobody has read yet was handed over, if there is
 * one (lib/prWakeUnread). What it stamped as listed never reached the session,
 * so those comments count as not listed, and `unlisted` names them: the message
 * that replaces it either stamps them again or leaves them without a stamp.
 */
export async function gatherWakeContext(ctx: Ctx, pr: PR, unreadAt?: number) {
  const read = await newestRows(ctx, "review_comments", pr._id);
  const unlisted: Id<"review_comments">[] = [];
  // A note still pending in someone's review has not been said; the agent
  // hears it when the review goes out, not before.
  const comments = read.rows.filter((c) => !c.pending_review).map((c) => {
    if (unreadAt == null || c.shepherd_listed_at !== unreadAt) return c;
    unlisted.push(c._id);
    return { ...c, shepherd_listed_at: undefined };
  });
  const reviews = (await newestRows(ctx, "reviews", pr._id)).rows;

  // Only tasks the PR's team or its shepherd's owner may link reach the prompt. Whoever can open the session can read the
  // prompt, so in a session a team sees a task is named only when it is that team's own.
  const owner = await shepherdOwner(ctx, pr);
  const home = pr.shepherd_conversation_id ? await ctx.db.get(pr.shepherd_conversation_id) : null;
  const readers = teamVisibleConvTeam(home);
  const tasks: Array<{ short_id: string; title: string }> = [];
  for (const taskId of await tasksOfPull(ctx, pr)) {
    const task = await ctx.db.get(taskId);
    if (!task || (readers && (await resolveWorkspaceKey(ctx as any, task)) !== `team:${String(readers)}`)) continue;
    if (await isTaskLinkable(ctx as any, task, { userId: owner?.userId as Id<"users"> | undefined, teamId: pr.team_id })) tasks.push({ short_id: task.short_id, title: task.title });
  }

  return {
    comments: outstandingThreads(comments, { prAuthor: pr.author_github_username, owner }),
    more_comments: read.more,
    unlisted,
    reviews: reviews
      .sort((a: any, b: any) => (a.submitted_at ?? 0) - (b.submitted_at ?? 0))
      .map((r: any) => ({
        author: r.author_github_username ?? "a reviewer",
        association: r.author_association,
        teammate: !!r.reviewer_user_id,
        state: r.state,
        body: r.body,
        url: r.html_url,
      })),
    tasks,
  };
}
