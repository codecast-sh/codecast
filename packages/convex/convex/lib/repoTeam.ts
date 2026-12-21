// Which team a repository belongs to, and the access a lease or deploy call needs to name one. Kept apart from the
// modules that use it (githubApp, githubWebhooks, changesDeploy, deployTargets*), which sit in the large import cycle:
// a module importing those loads ~4 MB of code on every call, and repoLeases:lease, polled every 5s by every waiter
// on one row, spent most of its ~0.5s transaction loading that code, which widened its write conflicts.

import type { Id } from "../_generated/dataModel";
import { parseOwnerRepo } from "@codecast/shared/contracts";
import { resolveTeamForPath } from "../privacy";
import { normalizeRepository, repositoryOwner } from "./gitRefs";
import { activeTeamMembershipFor, effectiveTeamForResource, isTeamMember, requireTeamMembership } from "./access";

export const teamKey = (teamId: Id<"teams">) => `team:${teamId}`;

export function repositoryArg(raw: string): string {
  const repository = parseOwnerRepo(raw);
  if (!repository) throw new Error(`"${raw}" is not an owner/name repository.`);
  return normalizeRepository(repository);
}

/** The team a CLI call means: the one it names (a member), else the repository's (deployTeamFor). */
export async function teamFor(ctx: any, userId: Id<"users">, repository: string, teamId?: Id<"teams">): Promise<Id<"teams">> {
  if (teamId) {
    await requireTeamMembership(ctx, userId, teamId);
    return teamId;
  }
  return await deployTeamFor(ctx, userId, repository);
}

/**
 * The team a repository's deploy belongs to, among the caller's teams. The
 * GitHub installation's team routes the repository's commits, so it wins when
 * the caller is in it; otherwise the one team whose members publish a checkout
 * of it (repo_sources). Two such teams is a question only the caller can
 * answer, so it asks for --team rather than picking.
 */
export async function deployTeamFor(
  ctx: { db: any },
  userId: Id<"users">,
  repository: string,
): Promise<Id<"teams">> {
  const team = await findDeployTeam(ctx, userId, repository);
  if (team) return team;
  throw new Error(`None of your teams has ${repository} connected (GitHub App or a published checkout); pass --team <name|id>.`);
}

/** deployTeamFor, answering null when none of the caller's teams works on the repository. */
export async function findDeployTeam(
  ctx: { db: any },
  userId: Id<"users">,
  repository: string,
): Promise<Id<"teams"> | null> {
  const installed = await resolveTeamForRepository(ctx, repository);
  if (installed && (await isTeamMember(ctx, userId, installed))) return installed;
  const sources = await ctx.db
    .query("repo_sources")
    .withIndex("by_repository", (q: any) => q.eq("repository", repository))
    .take(100);
  const teams: Id<"teams">[] = [];
  for (const id of new Set<Id<"teams">>(sources.map((s: any) => s.team_id))) {
    if (await isTeamMember(ctx, userId, id)) teams.push(id);
  }
  if (teams.length === 1) return teams[0];
  if (teams.length > 1) throw new Error(`More than one of your teams works on ${repository}; pass --team <name|id>.`);
  return null;
}

/**
 * The team a repository's activity routes to: the team that installed the App
 * on its owner account. Routing only — it grants nobody access on its own.
 */
export async function resolveTeamForRepository(
  ctx: { db: any },
  repository: string,
): Promise<Id<"teams"> | null> {
  // One rule for every installation (githubApp.routingTeamForInstallation):
  // a team install routes to its team, a personal install to wherever its
  // owner is working now. Attribution only — nothing is minted here.
  const installations = await ctx.db
    .query("github_app_installations")
    .withIndex("by_account_login", (q: any) => q.eq("account_login", repositoryOwner(repository)))
    .collect();
  for (const installation of installations) {
    const team = await routingTeamForInstallation(ctx, installation, repository);
    if (team) return team;
  }
  return null;
}

/**
 * The team an installation's activity routes to and serves.
 *
 * A TEAM installation routes to its team, read through the access layer so it
 * answers the same "which team owns this record" question as every other
 * resource. The row links no conversation, so the answer is always its
 * team_id; an undefined answer there would mean the access layer had started
 * narrowing a credential by conversation visibility, which reads to the
 * caller exactly like "nobody installed this app" — the owning team would
 * silently stop resolving its own installation. Say it.
 *
 * A PERSONAL installation is one person's credential, and a webhook carries
 * no "where" beyond the repository — so it routes to wherever its owner is
 * working right now: their active team, counted only with a live membership
 * (lib/access.activeTeamMembershipFor). PR rows, commits, PR triggers and
 * repository browsing in that team run through the owner's grant; switching
 * teams moves where NEW activity lands, and leaving the team ends it. An
 * owner in no team routes nowhere: the install still serves their own
 * imports and pushes, which name their workspace themselves.
 *
 * A PERSON'S repositories reach a team one at a time. A personal install, or a
 * team install on a GitHub user account, covers whatever that person keeps on
 * GitHub, side projects and private repositories included, so a repository
 * routes to the team only when its owner shares it there through the same
 * repository rule that shares their sessions (Settings › Sync). Without that
 * rule it routes nowhere: no rows, no browsing, no listing for teammates.
 */
export async function routingTeamForInstallation(
  ctx: { db: any },
  installation: InstallationScope,
  repository: string,
): Promise<Id<"teams"> | undefined> {
  const team = await installationScopeTeam(ctx, installation);
  const owner = installationOwner(installation);
  if (!team || !owner) return team;
  return (await ownerSharesRepository(ctx, owner, repository, team)) ? team : undefined;
}

type InstallationScope = {
  _id?: any;
  installation_id: number;
  team_id?: Id<"teams">;
  scope_user_id?: Id<"users">;
  account_type?: "User" | "Organization";
  installed_by_user_id?: Id<"users">;
  workspace?: string;
};

/**
 * The person whose repositories an installation covers, or undefined for an
 * organization's team install. GitHub lets only the account's owner install
 * the App on a user account, so its installer is that person.
 */
export function installationOwner(installation: InstallationScope): Id<"users"> | undefined {
  if (installation.scope_user_id) return installation.scope_user_id;
  return installation.account_type === "User" ? installation.installed_by_user_id : undefined;
}

/** Does `ownerId`'s repository rule share `repository` with `teamId`? */
async function ownerSharesRepository(
  ctx: { db: any },
  ownerId: Id<"users">,
  repository: string,
  teamId: Id<"teams">,
): Promise<boolean> {
  const mappings = await ctx.db
    .query("directory_team_mappings")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", ownerId))
    .collect();
  const share = resolveTeamForPath(mappings, undefined, undefined, undefined, normalizeRepository(repository));
  return !share.isPrivate && !!share.teamId && String(share.teamId) === String(teamId);
}

async function installationScopeTeam(
  ctx: { db: any },
  installation: InstallationScope,
): Promise<Id<"teams"> | undefined> {
  if (!installation.team_id) {
    if (!installation.scope_user_id) return undefined;
    return (await activeTeamMembershipFor(ctx as any, installation.scope_user_id))?.teamId;
  }
  const team = await effectiveTeamForResource(ctx as any, installation);
  if (!team) {
    throw new Error(
      `GitHub installation ${installation.installation_id} (row ${installation._id}) resolved to no team. ` +
        `A team installation must keep its team_id, so repair that row — and do not let a ` +
        `credential lookup be narrowed by conversation visibility.`,
    );
  }
  return team;
}
