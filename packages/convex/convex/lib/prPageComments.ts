// Ordinary comments on the pull request page, as they come back from GitHub.

import type { Doc } from "../_generated/dataModel";

/** How long a codecast page comment can wait for its GitHub id before its echo is no longer taken for it. */
export const ECHO_WINDOW_MS = 5 * 60 * 1000;

/**
 * The codecast row an inbound page comment is the echo of, if any.
 *
 * Codecast mirrors a comment written on the page to GitHub, and GitHub sends it
 * back. The mirror records the GitHub id on the row (`recordMirror`), which is
 * how the inbound side recognises it, but the webhook can arrive first. Until
 * the id lands, a codecast row for this pull request with no id, no file and
 * the same words, written in the last few minutes, is that comment: the caller
 * adopts it, as a line comment's echo is adopted. The window keeps a row whose
 * mirror failed days ago from swallowing a reviewer's later, identical words.
 */
export async function findPageEcho(
  ctx: { db: any },
  pr: Doc<"pull_requests">,
  body: string,
  now = Date.now(),
): Promise<Doc<"review_comments"> | null> {
  const text = body.trim();
  if (!text) return null;
  const rows: Doc<"review_comments">[] = await ctx.db
    .query("review_comments")
    .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pr._id))
    .collect();
  return rows
    .filter((r) => r.codecast_origin && !r.github_comment_id && !r.file_path && !r.pending_review
      && now - r.created_at <= ECHO_WINDOW_MS && String(r.content ?? "").trim() === text)
    .sort((a, b) => a.created_at - b.created_at)[0] ?? null;
}
