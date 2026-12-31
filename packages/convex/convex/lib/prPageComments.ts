// Ordinary comments on the pull request page, as they come back from GitHub.

import type { Doc } from "../_generated/dataModel";

/** How long a codecast page comment can wait for its GitHub id before its echo is no longer taken for it. */
export const ECHO_WINDOW_MS = 5 * 60 * 1000;

type Row = Pick<Doc<"review_comments">, "file_path" | "line_number">;

/** A comment on a line needs a commit to anchor to; without a line or a head commit it goes on the conversation. */
export const isAnchored = (comment: Row, headSha: string | undefined): boolean => !!(comment.file_path && comment.line_number && headSha);

/** GitHub threads review comments only: a reply to a line comment that has reached GitHub is a review reply. */
export const isThreaded = (parent: { github_comment_id?: number; file_path?: string } | null | undefined): boolean =>
  !!(parent?.github_comment_id && parent.file_path);

/**
 * Does the outbound mirror post this row as a comment on the pull request page
 * (the issues endpoint), which GitHub reports back as an issue_comment? The one
 * answer for the mirror (codeComments.mirrorToGitHub) and for the search for an
 * echo, so a row sent as a page comment is also found as one, whatever its
 * `file_path` says.
 */
export const goesOutAsPageComment = (
  comment: Row,
  headSha: string | undefined,
  parent: { github_comment_id?: number; file_path?: string } | null | undefined,
): boolean => !isThreaded(parent) && !isAnchored(comment, headSha);

/** What GitHub says about the author of an inbound comment. */
export type EchoAuthor = { login?: string; type?: string; id?: number | string } | undefined;

/** The account id as the rows keep it. */
export const githubIdOf = (author: EchoAuthor): string | undefined => (author?.id == null ? undefined : String(author.id));

/** The login the App's own comments carry, as the install link names the App. */
export const appBotLogin = (): string => `${process.env.GITHUB_APP_SLUG || "codecast-sh"}[bot]`.toLowerCase();

/**
 * Is `author` who the mirror posts this row as? With the team's App installed
 * the comment posts as the App's bot, otherwise as the linked GitHub account
 * of the row's own author (lib/prAppAccess.mirrorTokenFor). Anyone else's words
 * are a different comment, however alike.
 */
async function postedAs(ctx: { db: any }, row: Doc<"review_comments">, author: EchoAuthor): Promise<boolean> {
  const login = author?.login?.toLowerCase();
  if (!login) return false;
  if (author?.type === "Bot" || login.endsWith("[bot]")) return login === appBotLogin();
  if (!row.author_user_id) return false;
  const user: any = await ctx.db.get(row.author_user_id);
  if (!user) return false;
  if (user.github_username && user.github_username.toLowerCase() === login) return true;
  return author?.id != null && !!user.github_id && String(author.id) === String(user.github_id);
}

/**
 * The codecast row an inbound page comment is the echo of, if any.
 *
 * Codecast mirrors a comment written on the page to GitHub, and GitHub sends it
 * back. The mirror records the GitHub id on the row (`recordMirror`), which is
 * how the inbound side recognises it, but the webhook can arrive first. Until
 * the id lands, a codecast row for this pull request with no id, that goes out
 * as a page comment, with the same words, written in the last few minutes and
 * posted as this author, is that comment: the caller adopts it, as a line
 * comment's echo is adopted. The window keeps a row whose mirror failed days ago
 * from swallowing a reviewer's later, identical words, and bounds the read to
 * the rows of that window, not every comment on the pull request.
 */
export async function findPageEcho(
  ctx: { db: any },
  pr: Doc<"pull_requests">,
  comment: { body?: string | null; user?: EchoAuthor },
  now = Date.now(),
): Promise<Doc<"review_comments"> | null> {
  const text = (comment.body ?? "").trim();
  if (!text) return null;
  const rows: Doc<"review_comments">[] = await ctx.db
    .query("review_comments")
    .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pr._id).gt("_creationTime", now - ECHO_WINDOW_MS))
    .collect();
  const candidates = rows
    .filter((r) => r.codecast_origin && !r.github_comment_id && !r.pending_review && String(r.content ?? "").trim() === text)
    .sort((a, b) => a._creationTime - b._creationTime);
  for (const row of candidates) {
    const parent = row.parent_id ? await ctx.db.get(row.parent_id) : null;
    if (goesOutAsPageComment(row, pr.head_sha, parent) && (await postedAs(ctx, row, comment.user))) return row;
  }
  return null;
}

/**
 * Keep an inbound page comment the store has no row for by its GitHub id. False
 * when it is the echo of a codecast row: that row is adopted, as a line comment's
 * echo is, and `recordMirror` landing later writes the same id and link again,
 * which changes nothing. True when a new row was stored.
 */
export async function storePageComment(ctx: { db: any }, pr: Doc<"pull_requests">, comment: any, arrived: number): Promise<boolean> {
  const echo = await findPageEcho(ctx, pr, comment);
  if (echo) {
    await ctx.db.patch(echo._id, {
      github_comment_id: comment.id,
      html_url: comment.html_url,
      author_avatar_url: comment.user?.avatar_url,
    });
    return false;
  }
  await ctx.db.insert("review_comments", {
    pull_request_id: pr._id,
    github_comment_id: comment.id,
    content: comment.body,
    resolved: false,
    created_at: new Date(comment.created_at).getTime(),
    updated_at: new Date(comment.updated_at).getTime(),
    github_edited_at: new Date(comment.updated_at).getTime(),
    github_arrived: arrived,
    // The link and the face, as a line comment keeps them. Not author_kind:
    // "github" rows cannot be edited or deleted through codeComments.update and
    // remove, a change for these rows that this ingest has no business making.
    html_url: comment.html_url,
    author_github_username: comment.user.login,
    author_github_id: githubIdOf(comment.user),
    author_avatar_url: comment.user?.avatar_url,
    author_association: comment.author_association ?? undefined,
    codecast_origin: false,
  });
  return true;
}
