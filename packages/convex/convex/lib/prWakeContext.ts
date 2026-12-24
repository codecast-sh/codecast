// What a wake prompt lists for one pull request: the comments still waiting for
// an answer, the reviews, and the tasks it may name. Read from the rows when the
// message is built, never from what the webhook said.

import { isTaskLinkable } from "./gitRefs";
import { codecastWriterName, outstandingThreads } from "./prOutstanding";
import { isWatched, type WakeRow } from "./shepherdRows";
import { watchedWakeContext } from "./watchedPrContext";

export async function gatherWakeContext(ctx: { db: any }, pr: WakeRow) {
  if (isWatched(pr as any)) return await watchedWakeContext(ctx, pr as any);
  // A note still pending in someone's review has not been said; the agent
  // hears it when the review goes out, not before.
  const all = await ctx.db
    .query("review_comments")
    .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pr._id))
    .collect();
  const said = all.filter((c: any) => !c.pending_review);

  // A row written in codecast names its writer by account, not by login.
  const writers = new Map<string, any>();
  for (const c of said) {
    if (!c.codecast_origin || c.author_github_username || !c.author_user_id || writers.has(String(c.author_user_id))) continue;
    writers.set(String(c.author_user_id), await ctx.db.get(c.author_user_id));
  }
  const comments = said.map((c: any) => {
    const writer = c.author_github_username ? undefined : writers.get(String(c.author_user_id));
    return writer ? { ...c, author_github_username: writer.github_username, author_name: codecastWriterName(writer) } : c;
  });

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
    rows: all.length + reviews.length + writers.size,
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
