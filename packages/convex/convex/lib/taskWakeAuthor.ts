// Who may wake a task's shepherd: the rule of lib/prWakeAuthor.ts applied to a task.
//
// In codecast, a person (not an agent, not a bot account, not text posted from a session) who can open the task and
// is not the session's owner. In a tracker, what the tracker says about the author:
//
//   GitHub  author_association OWNER, MEMBER or COLLABORATOR, or a teammate whose linked GitHub account is in the
//           task's team (a private organization membership reaches us as CONTRIBUTOR or NONE). Never type Bot, never
//           the owner's own account. An owner with no linked GitHub account cannot be told from the session's own
//           words, so then only a linked teammate wakes it, as for pull requests.
//   Linear  the comment names a user and no bot actor, external user or integration (`author_bot: false`).
//   Kaneo   the comment carries a workspace member's user id (`author_bot: false`).
//   Both    neither says an author's role, and a webhook carries no email, so a person who cannot be told from the
//           owner (no email, or the owner's own) wakes nothing: the comment waits for the next briefing and the line
//           says why. A comment from an account that sent one codecast pushed (own_ids) is codecast's own voice.
//
// A change of title, description, assignee or state follows the same rule as far as the tracker names its actor: a bot
// or the owner's own name never wakes it, and a change that names nobody does.

import type { Doc } from "../_generated/dataModel";
import { resolveActorUserIdForTeam } from "../pull_requests";

type Ctx = { db: any };

export type TrackerWho = {
  provider: string;
  id?: string;
  login?: string;
  email?: string;
  /** True: a bot or an integration. False: the tracker says a person. Absent: it does not say. */
  bot?: boolean;
  /** GitHub's author_association, or the tracker's word for the standing. */
  role?: string;
};

/** The session's owner as a tracker could know them. */
export type ShepherdOwner = {
  userId: string;
  name?: string;
  email?: string;
  githubLogin?: string;
  githubId?: string;
  /** Tracker accounts that wrote what codecast pushed (task_shepherds.own_ids). */
  ownIds: readonly string[];
};

/** Why a tracker comment woke nothing, for the line. */
export type KeptWhy = "bot" | "own" | "role" | "unnamed";

export type Verdict = { wake: true } | { wake: false; why: KeptWhy };

const ROLES = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const hasRole = (role: string | undefined) => ROLES.has(String(role ?? "").toUpperCase());
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const isBotLogin = (login: string | undefined) => !!login && login.toLowerCase().endsWith("[bot]");

export function ownerOf(user: Pick<Doc<"users">, "_id" | "name" | "email" | "github_username" | "github_id"> | null, ownIds: readonly string[] = []): ShepherdOwner | null {
  if (!user) return null;
  return { userId: String(user._id), name: user.name ?? undefined, email: user.email ?? undefined, githubLogin: user.github_username ?? undefined, githubId: user.github_id ? String(user.github_id) : undefined, ownIds };
}

/** Is this the owner's own account in the tracker, or one that speaks for codecast there? */
export function isOwnVoice(who: TrackerWho, owner: ShepherdOwner): boolean {
  if (who.id && owner.ownIds.includes(who.id)) return true;
  if (who.provider === "github") return same(who.login, owner.githubLogin) || (!!who.id && !!owner.githubId && who.id === owner.githubId);
  return same(who.email, owner.email);
}

/**
 * May a comment written in a tracker wake the shepherd? `teammate` says the author is a codecast user of the task's
 * team other than the owner (known by their linked GitHub account, or by email).
 */
export function trackerCommentVerdict(who: TrackerWho, owner: ShepherdOwner, teammate: boolean): Verdict {
  if (who.bot === true || isBotLogin(who.login)) return { wake: false, why: "bot" };
  if (isOwnVoice(who, owner)) return { wake: false, why: "own" };
  if (who.provider === "github") {
    // An owner whose GitHub account is not linked cannot be told from the session's own words: only a teammate is known to be somebody else.
    if (!owner.githubLogin && !owner.githubId) return teammate ? { wake: true } : { wake: false, why: "unnamed" };
    return hasRole(who.role) || teammate ? { wake: true } : { wake: false, why: "role" };
  }
  // Linear and Kaneo: the tracker must say a person, and we must know it is not the owner.
  if (who.bot !== false) return { wake: false, why: "unnamed" };
  if (teammate) return { wake: true };
  return who.email && owner.email ? { wake: true } : { wake: false, why: "unnamed" };
}

/** The same rule for a change the tracker made: a named bot or the owner's own name wakes nothing, nobody named does. */
export function trackerActorMayWake(actor: { name?: string; bot?: boolean; role?: string; provider: string }, owner: ShepherdOwner): boolean {
  if (actor.bot === true || isBotLogin(actor.name)) return false;
  if (actor.name && (same(actor.name, owner.githubLogin) || same(actor.name, owner.name) || same(actor.name, owner.email))) return false;
  // GitHub names the standing of an author who edited their own issue: a stranger's own issue can be reopened by its author.
  if (actor.provider === "github" && actor.role !== undefined && !hasRole(actor.role)) return false;
  return true;
}

/** A codecast user of the task's team, other than the owner, whom the tracker's account maps to. */
export async function isTeammate(ctx: Ctx, task: Pick<Doc<"tasks">, "team_id">, who: TrackerWho, owner: ShepherdOwner): Promise<boolean> {
  if (!task.team_id) return false;
  let userId: unknown = null;
  if (who.provider === "github" && who.login) userId = await resolveActorUserIdForTeam(ctx, task.team_id, who.login, who.id);
  else if (who.email) {
    const user = await ctx.db.query("users").withIndex("email", (q: any) => q.eq("email", who.email)).first();
    const member = user && (await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", user._id).eq("team_id", task.team_id)).first());
    userId = member ? user._id : null;
  }
  return !!userId && String(userId) !== owner.userId;
}

/** What the line says when a comment was kept for the briefing and woke nothing. */
export const KEPT_TEXT: Record<KeptWhy, string> = {
  bot: "a bot's comment is kept for the next briefing",
  own: "the owner's own words wake nothing",
  role: "a comment from someone with no role on the repository is kept for the next briefing",
  unnamed: "the tracker did not say enough about who wrote a comment, so it is kept for the next briefing",
};
