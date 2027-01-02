// Issue sync's connection and delivery checks, and its Linear label lookup:
// which installation or connection serves a source, and whether one reaches a
// container. Split from issueSync.ts (line ratchet). Helpers only: this module
// defines no Convex functions.
import type { Doc, Id } from "../_generated/dataModel";
import * as linearApi from "../linearApi";
import { repositoryOwner } from "./gitRefs";
import { installationCoversRepo, installationForRepo, installationOwner, installationRoutingRepoTo, routingTeamForInstallation } from "../githubApp";
import { connectionForWork } from "../oauthConnectors";
import { decryptConnectionSecret } from "../tokenConnectors";
import { connectionPlace } from "./sealedPlaces";
import { siteKey, siteOfId } from "./issueProviders/jiraMapping";
import { parseStoredEndpoint } from "./issueEndpoint";
import { parseWorkspaceKey, workspaceGrantsAccess, workspaceKey } from "./accessKeys";

/** The fields of a source row these checks read. */
type SourceKeys = { user_id: Id<"users">; team_id?: Id<"teams">; workspace: string };

/**
 * Does the GitHub installation that sent a delivery serve this source? A
 * source row is keyed by repository name alone, so without this any workspace
 * that registered the name would receive the repository's issues. The
 * delivery must come from an installation whose team is the source's
 * workspace, or from the personal installation of the person who added the
 * source (their grant follows them into every workspace they work in, and out
 * of one they leave).
 */
export async function githubDeliveryServesSource(ctx: any, source: SourceKeys, payload: any, repo: string): Promise<boolean> {
  const installationId = payload?.installation?.id;
  if (typeof installationId !== "number") return false;
  const installation = await ctx.db
    .query("github_app_installations")
    .withIndex("by_installation_id", (q: any) => q.eq("installation_id", installationId))
    .first();
  if (!installation) return false;
  const owner = installationOwner(installation);
  if (owner && String(owner) === String(source.user_id)) return await workspaceGrantsAccess(ctx, source.user_id, source.workspace);
  let team: Id<"teams"> | undefined;
  try {
    team = await routingTeamForInstallation(ctx, installation, repo);
  } catch {
    return false;
  }
  return !!team && source.workspace === `team:${String(team)}`;
}

/**
 * Does a Linear delivery come from the Linear organization this source's
 * connection is for? Refused when the source has no connection, or when both
 * sides name an organization and they differ.
 */
export async function linearDeliveryServesSource(ctx: any, source: SourceKeys, payload: any): Promise<boolean> {
  const connection = await connectionForWork(ctx, "linear", { team_id: source.team_id, user_id: source.user_id });
  if (!connection) return false;
  const org = payload?.organizationId;
  if (typeof org === "string" && org && typeof connection.account_id === "string" && connection.account_id) {
    return org === connection.account_id;
  }
  return true;
}

export async function delegatedToSourceApp(ctx: any, source: SourceKeys, delegateId: string | undefined): Promise<boolean> {
  if (!delegateId) return false;
  const connection = await connectionForWork(ctx, "linear", { team_id: source.team_id, user_id: source.user_id });
  const appUserId = connection?.app_user_id;
  return typeof appUserId === "string" && appUserId !== "" && appUserId === delegateId;
}

/**
 * A Jira project's id carries its site. A connection reaches it only when the site it is for is that one: a team that holds
 * a connection to its own site must not claim a project of another, and so shut out the workspace that is connected to it.
 */
async function jiraConnectionReaches(ctx: any, teamId: Id<"teams"> | undefined, userId: Id<"users">, externalId: string): Promise<boolean> {
  const row = await connectionForWork(ctx, "jira", { team_id: teamId, user_id: userId });
  if (!row?.endpoint_enc) return false;
  const plain = await decryptConnectionSecret(row.endpoint_enc, connectionPlace("jira", row, "endpoint_enc"));
  const base = plain ? parseStoredEndpoint(plain)?.base_url : undefined;
  const site = siteKey(base);
  return !!site && siteOfId(externalId) === site;
}

/** The workspace of the connection a push with no source goes through (`connectionFor` in issueSync.ts picks it the same way), or null when none serves it. */
async function connectionWorkspace(ctx: any, task: any): Promise<string | null> {
  const { provider, repo } = task.external;
  const teamId: Id<"teams"> | undefined = task.team_id;
  const userId: Id<"users"> = task.user_id;
  const team = (id: Id<"teams">) => workspaceKey({ type: "team", teamId: id });
  const personal = workspaceKey({ type: "personal", userId });
  if (provider !== "github") {
    const row = await connectionForWork(ctx, provider, { team_id: teamId, user_id: userId });
    if (!row) return null;
    return row.team_id ? team(row.team_id) : personal;
  }
  if (!repo) return null;
  if (teamId && (await installationRoutingRepoTo(ctx, repo, teamId))) return team(teamId);
  const row = await installationForRepo(ctx, { repository: repo, user_id: userId });
  if (!row) return null;
  if (String(installationOwner(row)) === String(userId)) return personal;
  // A task that names its team never goes through another team's installation.
  const routed = teamId ? undefined : await routingTeamForInstallation(ctx, row, repo);
  return routed ? team(routed) : null;
}

/**
 * May this task's content go to its issue's provider? Every push asks here,
 * where the content is read. The task must be filed in the workspace of the
 * source it syncs with, or, when it has no source, in that of the connection
 * the push would go through. `team_id` only routes, so it never decides this.
 * A missing or unknown workspace, or no connection, is a no.
 */
export async function taskMaySync(ctx: any, task: any, source: { workspace: string } | null): Promise<boolean> {
  if (!task.workspace || !parseWorkspaceKey(task.workspace)) return false;
  if (source) return task.workspace === source.workspace;
  try {
    return task.workspace === (await connectionWorkspace(ctx, task));
  } catch (error) {
    // An installation row that names no team throws (repoTeam): it places nothing, so the edit waits.
    console.error(`issueSync.taskMaySync ${task.short_id}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** The source a linked task syncs with, or null once it is gone. */
export const sourceOf = async (ctx: any, task: any): Promise<Doc<"issue_sync_sources"> | null> =>
  (task.external?.source_id ? await ctx.db.get(task.external.source_id) : null);

/**
 * The provider id of the parent task's issue, when the parent has one on the
 * same provider; null when the task has no parent, and undefined when the
 * parent has no twin there (nothing to say to the provider).
 */
export async function parentIssueId(ctx: any, task: any): Promise<string | null | undefined> {
  if (!task.parent_id) return null;
  const parent = await ctx.db.get(task.parent_id);
  const ext = parent?.external;
  return ext && ext.provider === task.external?.provider ? ext.id : undefined;
}

/** Is this provider error the connection's credential, which only a reconnect mends? */
export function isAuthFailure(message: string): boolean {
  return /\b(401|403)\b|no_connection|unauthorized|authentication|invalid_grant|reconnect/i.test(message);
}

/** Does a connection of `teamId`, or the caller's own, reach this container? (addSourceFor) */
export async function connectionReaches(
  ctx: any,
  provider: string,
  teamId: Id<"teams"> | undefined,
  userId: Id<"users">,
  externalId: string,
): Promise<boolean> {
  if (provider === "jira") return await jiraConnectionReaches(ctx, teamId, userId, externalId);
  if (provider !== "github") return !!(await connectionForWork(ctx, provider, { team_id: teamId, user_id: userId }));
  const installs: any[] = await ctx.db
    .query("github_app_installations")
    .withIndex("by_account_login", (q: any) => q.eq("account_login", repositoryOwner(externalId)))
    .collect();
  for (const row of installs) {
    if (!installationCoversRepo(row, externalId)) continue;
    const owner = installationOwner(row);
    if (owner && String(owner) === String(userId)) return true;
    if (!teamId) continue;
    let team: Id<"teams"> | undefined;
    try {
      team = await routingTeamForInstallation(ctx, row, externalId);
    } catch {
      continue;
    }
    if (team && String(team) === String(teamId)) return true;
  }
  return false;
}

/** Does `userId` hold a personal connection that can reach this container? */
export async function hasPersonalConnection(
  ctx: any,
  provider: string,
  userId: Id<"users">,
  externalId: string,
): Promise<boolean> {
  if (provider !== "github") return !!(await connectionForWork(ctx, provider, { user_id: userId }));
  const installs = await ctx.db
    .query("github_app_installations")
    .withIndex("by_scope_user", (q: any) => q.eq("scope_user_id", userId))
    .collect();
  return installs.some((row: any) => installationCoversRepo(row, externalId));
}

/**
 * Label names -> Linear label ids, creating the ones neither the team nor the
 * workspace has.
 *
 * Creation is the one write the app actor may lack: Linear lets a workspace
 * forbid apps from minting team labels ("You are not allowed to create labels
 * in this team"). Such a label is reported in `refused`, not thrown — the
 * push still carries every label that exists, and the title, state and the
 * rest of the write, so one unknown label cannot park the whole task.
 */
export async function resolveLinearLabelIds(
  token: string,
  teamId: string,
  names: string[],
): Promise<{ ids: string[]; refused: string[] }> {
  if (names.length === 0) return { ids: [], refused: [] };
  const existing = await linearApi.fetchLabels(token, teamId);
  const byName = new Map(existing.map((l) => [l.name.toLowerCase(), l.id]));
  const ids: string[] = [];
  const refused: string[] = [];
  for (const name of names) {
    const hit = byName.get(name.toLowerCase());
    if (hit) {
      ids.push(hit);
      continue;
    }
    try {
      const created = await linearApi.createLabel(token, teamId, name);
      byName.set(name.toLowerCase(), created.id);
      ids.push(created.id);
    } catch (error) {
      if (!(error instanceof linearApi.LinearGraphqlError) || !error.forbidden) throw error;
      refused.push(name);
    }
  }
  return { ids, refused };
}
