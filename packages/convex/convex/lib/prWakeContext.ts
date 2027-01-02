// What a wake prompt lists for one pull request: the comments still waiting for
// an answer, the reviews, and the tasks it may name. Read from the rows when the
// message is built, never from what the webhook said.

import type { Doc, Id } from "../_generated/dataModel";
import { isTaskLinkable } from "./gitRefs";
import { codecastWriterName, outstandingThreads } from "./prOutstanding";
import { shepherdOwner } from "./prWakeAuthor";
import { isWatched, type WakeRow } from "./shepherdRows";
import { watchedWakeContext } from "./watchedPrContext";
import { tasksOfPull } from "./changeTasks";

type Ctx = { db: any };

/** The rows of one kind a wake reads: anyone may comment on a public pull request, as often as they like. */
export const ROWS_READ = 1000;

/** The newest rows of `table` on this pull request, oldest first, and whether older ones were left unread. */
export async function newestRows<T extends "review_comments" | "reviews">(ctx: Ctx, table: T, prId: WakeRow["_id"]): Promise<{ rows: Doc<T>[]; more: boolean }> {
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
export async function gatherWakeContext(ctx: Ctx, pr: WakeRow, unreadAt?: number) {
  if (isWatched(pr as any)) return await watchedWakeContext(ctx, pr as any, unreadAt);
  const read = await newestRows(ctx, "review_comments", pr._id);
  const unlisted: Id<"review_comments">[] = [];
  // A note still pending in someone's review has not been said; the agent
  // hears it when the review goes out, not before.
  const said = read.rows.filter((c) => !c.pending_review);

  // A row written in codecast names its writer by account, not by login.
  const writers = new Map<string, any>();
  for (const c of said) {
    if (!c.codecast_origin || c.author_github_username || !c.author_user_id || writers.has(String(c.author_user_id))) continue;
    writers.set(String(c.author_user_id), await ctx.db.get(c.author_user_id));
  }
  const comments = said.map((c) => {
    const writer = c.author_github_username ? undefined : writers.get(String(c.author_user_id));
    const heard = unreadAt == null || c.shepherd_listed_at !== unreadAt;
    if (!heard) unlisted.push(c._id);
    return {
      ...c,
      ...(heard ? {} : { shepherd_listed_at: undefined }),
      ...(writer ? { author_github_username: writer.github_username, author_name: codecastWriterName(writer) } : {}),
    };
  });
  const reviews = (await newestRows(ctx, "reviews", pr._id)).rows;

  // Only tasks the PR's team or its shepherd's owner may link reach the prompt.
  const owner = await shepherdOwner(ctx, pr);
  const tasks: Array<{ short_id: string; title: string }> = [];
  for (const taskId of await tasksOfPull(ctx, pr)) {
    const task = await ctx.db.get(taskId);
    if (task && (await isTaskLinkable(ctx as any, task, { userId: owner?.userId as Id<"users"> | undefined, teamId: pr.team_id }))) tasks.push({ short_id: task.short_id, title: task.title });
  }

  return {
    // The rows read, for the budget of a message that covers several pull requests.
    rows: read.rows.length + reviews.length + writers.size,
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
    // When each review came and whether codecast handed it to the session itself (lib/prWakeBatch drops a reason the session already heard).
    // A review is new to the session from the later of its own time and the moment codecast learned of it: a webhook that comes late is no older than the wake it missed.
    review_stamps: reviews.map((r: any) => ({ submitted_at: Math.max(r.submitted_at ?? 0, r._creationTime ?? 0), delivered: !!r.session_delivered_at })),
  };
}
