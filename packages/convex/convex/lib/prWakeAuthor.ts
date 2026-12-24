// Who may wake a pull request's shepherd. One rule for ordinary comments, line
// comments and reviews, so the three cannot drift apart.
//
// A person wakes it when they hold a role on the repository (GitHub's
// author_association is OWNER, MEMBER or COLLABORATOR), are not a bot, are not
// the pull request's author, and did not write the text through the session
// itself. Anyone else's words are still stored and still reach the briefing
// when it is built; they just never start a run.

import type { Doc } from "../_generated/dataModel";

type Ctx = { db: any };

/** What GitHub says about whoever wrote a comment or a review. */
export type WakeAuthor = { login?: string; type?: string; id?: number | string } | undefined;

// Roles that can write to the repository. An absent association is not a role.
const ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** The pure part: a human with a role, who is not the pull request's author. */
export function personWithRoleMayWake(author: WakeAuthor, association: string | null | undefined, prAuthor: string | undefined): boolean {
  const login = author?.login;
  if (!login || author?.type === "Bot" || login.toLowerCase().endsWith("[bot]")) return false;
  if (same(login, prAuthor)) return false;
  return ROLES.has(String(association ?? "").toUpperCase());
}

/** Did the person who owns the shepherding session write this? Logins compare without case; the numeric id survives a rename. */
export function isOwnerAuthor(author: WakeAuthor, owner: { login?: string; githubId?: string } | null): boolean {
  if (!owner || !author) return false;
  if (same(author.login, owner.login)) return true;
  return author.id != null && !!owner.githubId && String(author.id) === owner.githubId;
}

/**
 * May this comment or review wake the pull request's shepherd?
 *
 * A comment the session wrote is dropped when its author is the session
 * owner's GitHub account, by login (without case) or by GitHub id, which
 * survives a rename. A session posts under its owner's login, so on someone
 * else's pull request the author check alone would let it wake itself.
 */
export async function mayWakeShepherd(
  ctx: Ctx,
  pr: Doc<"pull_requests">,
  author: WakeAuthor,
  association: string | null | undefined,
): Promise<boolean> {
  if (!personWithRoleMayWake(author, association, pr.author_github_username)) return false;

  const conversation: any = pr.shepherd_conversation_id ? await ctx.db.get(pr.shepherd_conversation_id) : null;
  const owner: any = conversation?.user_id ? await ctx.db.get(conversation.user_id) : null;
  return !isOwnerAuthor(author, owner ? { login: owner.github_username, githubId: owner.github_id } : null);
}

/**
 * Is this ordinary comment the echo of one a person wrote in codecast?
 *
 * Codecast mirrors it to GitHub and GitHub sends it back. The mirror records
 * the GitHub id on the row, which is how the inbound side recognises it, but
 * the webhook can arrive first. Until the id lands, a codecast row for this
 * pull request with no id and the same words is that comment. A line comment
 * never needs this: its echo is adopted as a twin before the wake.
 */
export async function isCodecastEcho(ctx: Ctx, pr: Doc<"pull_requests">, body: string): Promise<boolean> {
  const text = body.trim();
  if (!text) return false;
  const rows = await ctx.db
    .query("review_comments")
    .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pr._id))
    .collect();
  return rows.some((r: any) => r.codecast_origin && !r.github_comment_id && !r.file_path && String(r.content ?? "").trim() === text);
}
