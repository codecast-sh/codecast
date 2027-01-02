// The App begins to serve a repository after a person's machine watched one of its pull requests: the shepherd moves
// to the `pull_requests` row, and the person's own row goes, in one mutation. Nothing it knew is lost and nothing is
// said twice. docs/architecture/pull-requests.md S7.
//
//   - What the machine saw becomes real rows (review_comments, reviews) under the GitHub ids the webhooks use, so a
//     webhook for the same comment finds its row, stores nothing and wakes nothing (githubWebhooks: "existing").
//   - The shepherd's fields go over as they stand: the session, the trigger (and a message not yet picked up on it),
//     the choice of what wakes it, the hour's noise stamps, the wake count and the reasons that wait. The old retry
//     chain was scheduled against the row that is going away and ends by itself, so a reasons list gets a chain of
//     its own on the new row.
//   - Only a person who can open the pull request (a member of its team) moves, and only onto a row nobody else's
//     session shepherds: a takeover never unseats anyone. The others keep their own row and their polling.

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { canAccessPullRequest } from "./access";
import { BATCH_FIRST_WAIT_MS, newChainMark } from "./prWakeRetry";
import { isCurrentWakeReason } from "./prWakeReasons";
import { refreshConversationPrStatus } from "../prShepherd";

type Ctx = { db: any; scheduler?: any };

async function adopt(ctx: Ctx, pr: Doc<"pull_requests">, w: Doc<"watched_pull_requests">): Promise<void> {
  for (const n of w.notes ?? []) {
    if (n.kind === "review") {
      const known = await ctx.db.query("reviews").withIndex("by_github_review_id", (q: any) => q.eq("github_review_id", n.github_id)).first();
      if (known || !["approved", "changes_requested", "commented", "dismissed"].includes(n.review_state ?? "commented")) continue;
      await ctx.db.insert("reviews", { pull_request_id: pr._id, author_github_username: n.author_login, author_association: n.author_association, github_review_id: n.github_id, html_url: n.html_url, state: n.review_state ?? "commented", body: n.body || undefined, submitted_at: n.created_at });
      continue;
    }
    const known = await ctx.db.query("review_comments").withIndex("by_github_comment_id", (q: any) => q.eq("github_comment_id", n.github_id)).first();
    if (known) continue;
    await ctx.db.insert("review_comments", {
      pull_request_id: pr._id, repository: pr.repository, content: n.body, resolved: false, created_at: n.created_at, updated_at: n.edited_at ?? n.created_at,
      github_comment_id: n.github_id, html_url: n.html_url, file_path: n.file_path, line_number: n.line_number, github_in_reply_to_id: n.in_reply_to_id,
      author_github_username: n.author_login, author_association: n.author_association,
      // As the webhooks store them: a line comment belongs to the session and its review, a page comment names neither (lib/prPageComments).
      ...(n.kind === "line" ? { author_kind: "github" as const, conversation_id: w.shepherd_conversation_id, github_review_id: n.review_id } : {}),
      codecast_origin: false, ...(n.listed_at != null ? { shepherd_listed_at: n.listed_at } : {}),
    });
  }
}

/** Move every watcher of this pull request who can. Returns how many moved. */
export async function takeOverWatched(ctx: Ctx, prId: Id<"pull_requests">, now = Date.now()): Promise<number> {
  const pr = (await ctx.db.get(prId)) as Doc<"pull_requests"> | null;
  if (!pr) return 0;
  const rows: Doc<"watched_pull_requests">[] = await ctx.db.query("watched_pull_requests").withIndex("by_repository_number", (q: any) => q.eq("repository", pr.repository).eq("number", pr.number)).collect();
  let moved = 0;
  for (const w of rows) {
    const current = (await ctx.db.get(prId)) as Doc<"pull_requests">;
    if (!w.shepherd_conversation_id || !(await canAccessPullRequest(ctx as any, w.user_id, current))) continue;
    if (current.shepherd_enabled && current.shepherd_conversation_id) continue;
    await adopt(ctx, current, w);
    const row = { ...current, shepherd_conversation_id: w.shepherd_conversation_id, shepherd_enabled: w.shepherd_enabled, shepherd_wakes: w.shepherd_wakes };
    const waiting = (w.shepherd_pending_reasons ?? []).filter((r) => isCurrentWakeReason(row as any, r));
    const mark = waiting.length ? newChainMark(now) : undefined;
    await ctx.db.patch(prId, {
      shepherd_conversation_id: w.shepherd_conversation_id, shepherd_enabled: w.shepherd_enabled, shepherd_task_id: w.shepherd_task_id, shepherd_wakes: w.shepherd_wakes,
      shepherd_last_wake_at: w.shepherd_last_wake_at, shepherd_unheard_at: w.shepherd_unheard_at, shepherd_last_wake_reason: w.shepherd_last_wake_reason, shepherd_last_wake_reasons: w.shepherd_last_wake_reasons, shepherd_wake_count: w.shepherd_wake_count,
      shepherd_wake_task_id: w.shepherd_wake_task_id, shepherd_noise_wakes: w.shepherd_noise_wakes,
      shepherd_pending_reasons: waiting, shepherd_wake_chain_until: mark,
    });
    if (mark !== undefined) await ctx.scheduler?.runAfter(BATCH_FIRST_WAIT_MS, internal.prShepherd.wake, { pr_id: prId, reason: waiting[0], attempt: 1, chain: mark });
    await ctx.db.delete(w._id);
    await refreshConversationPrStatus(ctx, w.shepherd_conversation_id);
    moved++;
  }
  return moved;
}
