// Who may wake a pull request's shepherd. One rule for ordinary comments, line
// comments and reviews, so the three cannot drift apart.
//
// A person wakes it when they hold a role on the repository (GitHub's
// author_association is OWNER, MEMBER or COLLABORATOR), are not a bot, are not
// the pull request's author, and did not write the text through the session
// itself. A teammate whose organization membership is private reaches GitHub's
// payload as CONTRIBUTOR or NONE, so a codecast user with that linked GitHub
// account who is a member of the pull request's team counts as holding a role
// too. Anyone else's words are still stored and still reach the briefing when
// it is built; they just never start a run.

import type { Doc, Id } from "../_generated/dataModel";
import { resolveActorUserIdForTeam } from "../pull_requests";
import { canAccessPullRequest } from "./access";
import type { WakeRow } from "./shepherdRows";

type Ctx = { db: any };

/** What GitHub says about whoever wrote a comment or a review. */
export type WakeAuthor = { login?: string; type?: string; id?: number | string } | undefined;

// Roles that can write to the repository. An absent association is not a role.
const ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

const hasRole = (association: string | null | undefined) => ROLES.has(String(association ?? "").toUpperCase());

/** A person, not a bot, who is not the pull request's author. */
function humanNotAuthor(author: WakeAuthor, prAuthor: string | undefined): boolean {
  const login = author?.login;
  if (!login || author?.type === "Bot" || login.toLowerCase().endsWith("[bot]")) return false;
  return !same(login, prAuthor);
}

/** The pure part: a human with a role, who is not the pull request's author. */
export function personWithRoleMayWake(author: WakeAuthor, association: string | null | undefined, prAuthor: string | undefined): boolean {
  return humanNotAuthor(author, prAuthor) && hasRole(association);
}

/**
 * The codecast user in the pull request's team with this GitHub account. The GitHub
 * id (a webhook carries it) settles it when there is one, as everywhere else
 * that matches an account to a member; the login is tried as written and then
 * lowercased.
 */
async function teamMemberOf(ctx: Ctx, pr: WakeRow & { team_id: NonNullable<WakeRow["team_id"]> }, author: NonNullable<WakeAuthor>): Promise<Id<"users"> | null> {
  const login = author.login!;
  for (const candidate of new Set([login, login.toLowerCase()])) {
    const userId = await resolveActorUserIdForTeam(ctx, pr.team_id, candidate, author.id);
    if (userId) return userId;
  }
  return null;
}

/**
 * Has this person signed in to codecast? A GitHub org import makes a member for
 * every account in the org, the session owner's own among them; only a sign-in
 * leaves an auth account.
 */
async function hasSignedIn(ctx: Ctx, userId: Id<"users">): Promise<boolean> {
  return !!(await ctx.db.query("authAccounts").withIndex("userIdAndProvider", (q: any) => q.eq("userId", userId)).first());
}

/** The person whose session shepherds this pull request, as GitHub knows them. Null when no session does. */
export async function shepherdOwner(ctx: Ctx, pr: Pick<Doc<"pull_requests">, "shepherd_conversation_id">): Promise<{ userId?: string; login?: string; githubId?: string } | null> {
  const conversation: any = pr.shepherd_conversation_id ? await ctx.db.get(pr.shepherd_conversation_id) : null;
  if (!conversation) return null;
  const user: any = conversation.user_id ? await ctx.db.get(conversation.user_id) : null;
  return { userId: conversation.user_id ? String(conversation.user_id) : undefined, login: user?.github_username, githubId: user?.github_id };
}

/** Can the owner's own GitHub words be recognised? */
export const isLinked = (owner: { login?: string; githubId?: string } | null): boolean => !!(owner?.login || owner?.githubId);

/** Did the person who owns the shepherding session write this? Logins compare without case; the numeric id survives a rename. */
export function isOwnerAuthor(author: WakeAuthor, owner: { login?: string; githubId?: string } | null): boolean {
  if (!owner || !author) return false;
  if (same(author.login, owner.login)) return true;
  return author.id != null && !!owner.githubId && String(author.id) === owner.githubId;
}

/** Did an account the owner's own machines read and post with write this? Known for a watched pull request (lib/watchedPrValidators). */
export const isReaderAuthor = (author: WakeAuthor, readers: WakeRow["readers"]): boolean => (readers ?? []).some((r) => isOwnerAuthor(author, { login: r.login, githubId: r.id }));

/**
 * May this comment or review wake the pull request's shepherd?
 *
 * A comment the session wrote is dropped when its author is the session
 * owner's GitHub account, by login (without case) or by GitHub id, which
 * survives a rename. A session posts under its owner's login, so on someone
 * else's pull request the author check alone would let it wake itself.
 *
 * An owner with no linked GitHub login or id cannot be told apart that way, so
 * any GitHub account might be the session's own voice. Then only a teammate
 * with a linked GitHub account who has signed in to codecast wakes it: that one
 * is known to be somebody else. A member a GitHub org import made is not: it may
 * hold the owner's own GitHub account.
 * Everyone else's words are still stored and listed at the next wake, and the
 * shepherd line says that linking GitHub lets them wake it (prShepherd.wakeLimits).
 */
export async function mayWakeShepherd(
  ctx: Ctx,
  pr: WakeRow,
  author: WakeAuthor,
  association: string | null | undefined,
): Promise<boolean> {
  if (!humanNotAuthor(author, pr.author_github_username)) return false;

  const owner = await shepherdOwner(ctx, pr);
  if (isOwnerAuthor(author, owner) || isReaderAuthor(author, pr.readers)) return false;
  // A pull request the owner's own machine reads has no team, and names the accounts that machine posts with: there GitHub's own word, the association, makes a role.
  const teammate = async () => (pr.team_id != null ? await teamMemberOf(ctx, pr as WakeRow & { team_id: NonNullable<WakeRow["team_id"]> }, author!) : null);
  if (owner && !isLinked(owner) && !pr.readers?.length) {
    const member = await teammate();
    return !!member && (await hasSignedIn(ctx, member));
  }
  return hasRole(association) || !!(await teammate());
}

/**
 * May this comment, written in codecast, wake the pull request's shepherd?
 *
 * A person's own words only: a session posts through `cast pr comment`, which
 * marks the row `author_kind: "agent"`. The writer is known by their codecast
 * account, so no GitHub role is asked: they must be able to open the pull
 * request (a member of its team), and must be neither the session's owner nor
 * the pull request's author, who does not wake it from GitHub either. A note in
 * a review not yet sent has not been said.
 */
export async function codecastCommentMayWake(ctx: Ctx, pr: Doc<"pull_requests">, comment: Doc<"review_comments">): Promise<boolean> {
  if (!comment.codecast_origin || comment.pending_review || comment.author_kind === "agent") return false;
  if (!comment.author_user_id || !comment.content.trim() || !pr.shepherd_conversation_id) return false;
  const conversation: any = await ctx.db.get(pr.shepherd_conversation_id);
  if (!conversation || String(conversation.user_id) === String(comment.author_user_id)) return false;
  const writer: any = await ctx.db.get(comment.author_user_id);
  if (!writer || same(writer.github_username, pr.author_github_username)) return false;
  return await canAccessPullRequest(ctx as any, writer._id, pr);
}
