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
 *
 * An owner with no linked GitHub login or id cannot be told apart that way, and
 * the session's replies would wake it again and again. Then a comment or review
 * written while a run was going (`at`, GitHub's own time) does not wake it. It
 * is still stored and listed at the next wake, so a teammate's comment from
 * inside that window waits for the next event instead of starting a run.
 */
export async function mayWakeShepherd(
  ctx: Ctx,
  pr: Doc<"pull_requests">,
  author: WakeAuthor,
  association: string | null | undefined,
  at?: number,
): Promise<boolean> {
  if (!personWithRoleMayWake(author, association, pr.author_github_username)) return false;

  const conversation: any = pr.shepherd_conversation_id ? await ctx.db.get(pr.shepherd_conversation_id) : null;
  const owner: any = conversation?.user_id ? await ctx.db.get(conversation.user_id) : null;
  const identity = owner ? { login: owner.github_username, githubId: owner.github_id } : null;
  if (isOwnerAuthor(author, identity)) return false;
  if (!identity?.login && !identity?.githubId && at != null && (await duringRun(ctx, pr, at))) return false;
  return true;
}

/**
 * Was a run going at `at`? A wake hands its prompt over at `shepherd_last_wake_at`
 * and the run ends at the trigger's `last_run_at`; a run still going has no end
 * yet. The webhook can come after the run ended, so the comment's own time is
 * what is compared, not the moment it arrived.
 */
async function duringRun(ctx: Ctx, pr: Doc<"pull_requests">, at: number): Promise<boolean> {
  const start = pr.shepherd_last_wake_at;
  if (start == null || at < start || !pr.shepherd_task_id) return false;
  const task: any = await ctx.db.get(pr.shepherd_task_id);
  if (!task) return false;
  return task.status === "running" || (task.last_run_at != null && at <= task.last_run_at);
}
