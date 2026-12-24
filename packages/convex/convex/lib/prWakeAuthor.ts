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

// A session posts under the GitHub account of the person who owns it, so its
// own comments are told apart by this marker on mirrored text as well.
const OWN_MARKER = "codecast_comment_id:";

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
 * `body` is the text, so a comment codecast mirrored can be told apart even
 * when its webhook beats the stamp that records its GitHub id. A comment the
 * session wrote is dropped on three signals, any one enough: the author is the
 * session owner's GitHub account (by login, then by id), the text carries
 * codecast's marker, or a codecast row for this pull request is waiting for a
 * GitHub id with the same words.
 */
export async function mayWakeShepherd(
  ctx: Ctx,
  pr: Doc<"pull_requests">,
  author: WakeAuthor,
  association: string | null | undefined,
  body?: string,
): Promise<boolean> {
  if (!personWithRoleMayWake(author, association, pr.author_github_username)) return false;
  if (body?.includes(OWN_MARKER)) return false;

  const conversation: any = pr.shepherd_conversation_id ? await ctx.db.get(pr.shepherd_conversation_id) : null;
  const owner: any = conversation?.user_id ? await ctx.db.get(conversation.user_id) : null;
  if (isOwnerAuthor(author, owner ? { login: owner.github_username, githubId: owner.github_id } : null)) return false;

  const text = body?.trim();
  if (text) {
    const rows = await ctx.db
      .query("review_comments")
      .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pr._id))
      .collect();
    if (rows.some((r: any) => r.codecast_origin && !r.github_comment_id && String(r.content ?? "").trim() === text)) return false;
  }
  return true;
}
