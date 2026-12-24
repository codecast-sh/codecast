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

import type { Doc } from "../_generated/dataModel";
import { resolveActorUserIdForTeam } from "../pull_requests";
import { canAccessPullRequest } from "./access";
import { SHEPHERD_MAX_RUNTIME_MS } from "./prWakeRetry";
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
 * Is this GitHub account a codecast user in the pull request's team? The GitHub
 * id (a webhook carries it) settles it when there is one, as everywhere else
 * that matches an account to a member; the login is tried as written and then
 * lowercased.
 */
async function isTeamMember(ctx: Ctx, pr: WakeRow & { team_id: NonNullable<WakeRow["team_id"]> }, author: NonNullable<WakeAuthor>): Promise<boolean> {
  const login = author.login!;
  for (const candidate of new Set([login, login.toLowerCase()])) {
    if (await resolveActorUserIdForTeam(ctx, pr.team_id, candidate, author.id)) return true;
  }
  return false;
}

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
 * An owner with no linked GitHub login or id cannot be told apart that way, and
 * the session's replies would wake it again and again. Then a comment or review
 * written while a run was going (`at`, GitHub's own time) does not wake it. It
 * is still stored and listed at the next wake, so a teammate's comment from
 * inside that window waits for the next event instead of starting a run.
 */
export async function mayWakeShepherd(
  ctx: Ctx,
  pr: WakeRow,
  author: WakeAuthor,
  association: string | null | undefined,
  at?: number,
): Promise<boolean> {
  if (!humanNotAuthor(author, pr.author_github_username)) return false;

  const conversation: any = pr.shepherd_conversation_id ? await ctx.db.get(pr.shepherd_conversation_id) : null;
  const owner: any = conversation?.user_id ? await ctx.db.get(conversation.user_id) : null;
  const identity = owner ? { login: owner.github_username, githubId: owner.github_id } : null;
  if (isOwnerAuthor(author, identity) || isReaderAuthor(author, pr.readers)) return false;
  if (!identity?.login && !identity?.githubId && !pr.readers?.length && at != null && (await duringRun(ctx, pr, at))) return false;
  // A pull request read by its owner's own machine has no team: there only GitHub's own word, the association, makes a role.
  return hasRole(association) || (pr.team_id != null && (await isTeamMember(ctx, pr as WakeRow & { team_id: NonNullable<WakeRow["team_id"]> }, author!)));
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

/**
 * Was a run going at `at`? A wake hands its prompt over at `shepherd_last_wake_at`
 * and the run ends at the trigger's `last_run_at`; a run still going has no end
 * yet. The webhook can come after the run ended, so the comment's own time is
 * what is compared, not the moment it arrived. A run that failed or was parked
 * never sets `last_run_at`: when it is older than the wake (or absent) and the
 * trigger is not running, the window ends at the run's own time limit. The run is
 * the trigger that carried the pull request's last wake (`shepherd_wake_task_id`).
 */
async function duringRun(ctx: Ctx, pr: WakeRow, at: number): Promise<boolean> {
  const start = pr.shepherd_last_wake_at;
  // The run is the trigger that carried the last wake: the lead's, when one message covered several pull requests.
  const taskId = pr.shepherd_wake_task_id ?? pr.shepherd_task_id;
  if (start == null || at < start || !taskId) return false;
  const task: any = await ctx.db.get(taskId);
  if (!task) return false;
  if (task.status === "running") return true;
  const ended = task.last_run_at != null && task.last_run_at >= start;
  return at <= (ended ? task.last_run_at : start + SHEPHERD_MAX_RUNTIME_MS);
}
