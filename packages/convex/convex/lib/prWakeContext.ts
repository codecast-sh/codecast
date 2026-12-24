// What a wake prompt lists for one pull request: the comments still waiting for
// an answer, the reviews, and the tasks it may name. Read from the rows when the
// message is built, never from what the webhook said.

import type { Doc } from "../_generated/dataModel";
import { isTaskLinkable } from "./gitRefs";
import { outstandingThreads } from "./prOutstanding";

type PR = Doc<"pull_requests">;

export async function gatherWakeContext(ctx: { db: any }, pr: PR) {
  // A note still pending in someone's review has not been said; the agent
  // hears it when the review goes out, not before.
  const all = await ctx.db
    .query("review_comments")
    .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pr._id))
    .collect();
  const comments = all.filter((c: any) => !c.pending_review);

  const reviews = await ctx.db
    .query("reviews")
    .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pr._id))
    .collect();

  // Only tasks the PR's team or its shepherd's owner may link reach the prompt.
  const shepherd: any = pr.shepherd_conversation_id ? await ctx.db.get(pr.shepherd_conversation_id) : null;
  const ownerUser: any = shepherd?.user_id ? await ctx.db.get(shepherd.user_id) : null;
  const tasks: Array<{ short_id: string; title: string }> = [];
  for (const taskId of pr.task_ids ?? []) {
    const task = await ctx.db.get(taskId);
    if (task && (await isTaskLinkable(ctx as any, task, { userId: shepherd?.user_id, teamId: pr.team_id }))) tasks.push({ short_id: task.short_id, title: task.title });
  }

  return {
    // The rows read, for the budget of a message that covers several pull requests.
    rows: all.length + reviews.length,
    comments: outstandingThreads(comments, {
      prAuthor: pr.author_github_username,
      owner: { login: ownerUser?.github_username, userId: shepherd?.user_id ? String(shepherd.user_id) : undefined },
    }),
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
    review_stamps: reviews.map((r: any) => ({ submitted_at: r.submitted_at ?? 0, delivered: !!r.session_delivered_at })),
  };
}
