// Browsing a repository from codecast.
//
// The source, history and blame pages read from one cache (repo_cache) that is
// filled from two directions. A team member's daemon fills it from their local
// checkout (ingestLocal): branches, tags, history, the root tree and the readme
// arrive whenever the refs move, in the same shapes GitHub answers with, and
// anything deeper is asked of the checkout on demand (requestLocalRead). GitHub,
// through the App installation the repository's team has, fills it too: on
// demand when nobody publishes a checkout, and as the fallback when every
// checkout declines a read or none answers in time. The checkout comes first
// because it is where the work is: a commit that is not pushed yet, a branch
// measured against its upstream, a file at a local ref exist there and nowhere
// else, and GitHub can only answer for what has already left the machine.
// Every page reads the same rows whichever side wrote them. Nothing here syncs
// to the client store — these pages are read per view, and a repository is far
// too large to mirror.
//
// Freshness is per kind, and the one rule worth stating: content addressed by a
// full commit sha never changes, so it is cached forever. Everything reached by
// a branch name is cached for minutes, because a branch moves.

import { v } from "convex/values";
import { PAGE_BYTES, commitRowFor, everyTeamsSha, finderWithin, shaIs, teamIdsOfPerson, teamSha } from "./lib/commitRows";
import { action, mutation, query, internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import { cacheKeyFor, refreshSpec, type Refresh, type SpecParams } from "./lib/repoRefreshSpec";
export { cacheKeyFor };
import { getAuthUserId } from "@convex-dev/auth/server";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUser } from "./lib/auth";
import { activeTeamMembershipFor, makePermanent, canAccessCommit, canAccessConversation, canAccessPullRequest, canAccessTask, isTeamMember, runsForWorkspace } from "./lib/access";
import { conversationFromSessionTrailer, extractSessionTrailer, isHarnessScratch, normalizeRepository, repositoryOwner } from "./lib/gitRefs";
import { installationCoversRepo, installationOwner, routingTeamForInstallation } from "./githubApp";
import { getAuthenticatedUserId } from "./pendingMessages";
import { resolveCreationPrivacy } from "./privacy";
import { applyCommitFilesTo } from "./commits";
import { inferCommitsByOverlap, matchFileLines } from "./blame";
import { newResolveCaches, resolveCommitSessions, type BlameViewer } from "./lib/commitSessions";
import { BLAME_ALGORITHM_VERSION, contentLinesToMatch, overlapLinesBySha } from "@codecast/shared/blame";
import { WORKTREES_KIND, mergeWorktreesPayload, type WorktreesPayload } from "@codecast/shared/contracts";
import { localCommitFiles } from "./lib/localCommitFiles";
import { commitTeams, fetchCommitFromGitHub, installationToken } from "./lib/repoGitHub";
import { markCommitDirty } from "./lib/changesDirty";
import { teamRepositories } from "./lib/teamRepositories";

const MINUTE = 60 * 1000;
const TTL: Record<string, number> = {
  branches: 2 * MINUTE,
  branchdetails: 2 * MINUTE,
  tree: 10 * MINUTE,
  blob: 10 * MINUTE,
  log: 2 * MINUTE,
  blame: 60 * MINUTE,
  compare: 10 * MINUTE,
  meta: 10 * MINUTE,
  tags: 2 * MINUTE,
  readme: 10 * MINUTE,
  lastcommits: 10 * MINUTE,
  search: 5 * MINUTE,
  pulls: 2 * MINUTE,
};

/** How long the public route trusts a cached visibility answer. */
export const META_VISIBILITY_TTL = 10 * MINUTE;

const FULL_SHA = /^[0-9a-f]{40}$/i;

/** How long a cached answer stays good. Content pinned to a sha never moves. */
export function ttlFor(kind: string, ref: string, path = ""): number {
  if (FULL_SHA.test(ref) && (kind !== "compare" || FULL_SHA.test(path))) return Number.POSITIVE_INFINITY;
  return TTL[kind] ?? 5 * MINUTE;
}

function isFresh(row: { kind: string; ref: string; path?: string; fetched_at: number } | null, now: number): boolean {
  if (!row) return false;
  return now - row.fetched_at < ttlFor(row.kind, row.ref, row.path);
}

// ── Which repositories a person may browse ──

/**
 * The installation a user may use for a repository, or null.
 *
 * The one predicate behind every read here, mirroring githubApp's rule: the
 * installation must cover the repository, must not be suspended, and the caller
 * must belong to the team that owns it.
 */
async function installationForUser(
  ctx: { db: any },
  userId: Id<"users">,
  repository: string,
): Promise<{ team_id: Id<"teams">; installation_id: number } | null> {
  for (const candidate of await installationsForOwner(ctx, repository)) {
    if (!installationCoversRepo(candidate, repository)) continue;
    // Browsing stamps every cached row with a team, so an installation admits
    // a viewer through the team it routes to (githubApp.routingTeamForInstallation):
    // its own team, or for a personal install the owner's current team. The
    // person whose repository it is browses it wherever they are working.
    const routed = await routingTeamForInstallation(ctx, candidate, repository);
    const team = routed ?? (String(installationOwner(candidate)) === String(userId)
      ? (await activeTeamMembershipFor(ctx as any, userId))?.teamId
      : undefined);
    if (!team || !(await isTeamMember(ctx, userId, team))) continue;
    return { team_id: team, installation_id: candidate.installation_id };
  }
  return null;
}

/** The installations under a repository's owner, by the canonical owner spelling. */
async function installationsForOwner(ctx: { db: any }, repository: string) {
  return await ctx.db
    .query("github_app_installations")
    .withIndex("by_account_login", (q: any) => q.eq("account_login", repositoryOwner(repository)))
    .collect();
}

/**
 * The installation covering a repository, with nobody asking.
 *
 * The public route has no viewer to check membership against, so this is
 * deliberately the same rule as installationForUser minus the team test. It
 * grants nothing on its own: it only says which credential can reach GitHub,
 * and the route decides separately whether the repository may be shown.
 */
async function installationForRepository(
  ctx: { db: any },
  repository: string,
): Promise<{ team_id: Id<"teams">; installation_id: number } | null> {
  for (const candidate of await installationsForOwner(ctx, repository)) {
    if (!installationCoversRepo(candidate, repository)) continue;
    const team = await routingTeamForInstallation(ctx, candidate, repository);
    if (!team) continue;
    return { team_id: team, installation_id: candidate.installation_id };
  }
  return null;
}

/** Whether a checkout still publishes to its team: its owner is on it. */
const stillPublishes = (ctx: { db: any }, source: { user_id: Id<"users">; team_id: Id<"teams"> }) => runsForWorkspace(ctx, source.user_id, `team:${source.team_id}`);

/** The checkouts publishing a repository (repos.ingestLocal), whichever team they belong to, by people still on it. */
export async function localSourcesFor(ctx: { db: any }, repository: string) {
  const rows = await ctx.db
    .query("repo_sources")
    .withIndex("by_repository", (q: any) => q.eq("repository", normalizeRepository(repository)))
    .collect();
  const enabled = rows.filter((row: any) => row.enabled);
  // One person publishes a repository from several machines: ask once per person and team.
  const asked = new Map<string, Promise<boolean>>();
  const stands = await Promise.all(enabled.map((row: any) => {
    const k = `${row.user_id}|${row.team_id}`;
    if (!asked.has(k)) asked.set(k, stillPublishes(ctx, row));
    return asked.get(k)!;
  }));
  return enabled.filter((_: any, i: number) => stands[i]);
}

/**
 * How a viewer may browse a repository, or null.
 *
 * Two ways in, and a viewer may hold both: a teammate's local checkout that
 * publishes the repository (`local_team_id`, the team it publishes to), and
 * the GitHub App installation their team has (`installation_id`, which also
 * carries the credential that fetches from GitHub). Reads prefer the checkout
 * and fall back to the installation; `source` names which of the two admits
 * the viewer at all, and `team_id` stamps the rows GitHub writes.
 */
export type BrowseAccess = {
  team_id: Id<"teams">;
  installation_id?: number;
  source: "installation" | "local";
  local_team_id?: Id<"teams">;
};

async function browseAccessForUser(
  ctx: { db: any },
  userId: Id<"users">,
  repository: string,
): Promise<BrowseAccess | null> {
  let local_team_id: Id<"teams"> | undefined;
  for (const source of await localSourcesFor(ctx, repository)) {
    if (await isTeamMember(ctx, userId, source.team_id)) { local_team_id = source.team_id; break; }
  }
  const installation = await installationForUser(ctx, userId, repository);
  if (installation) return { ...installation, source: "installation", local_team_id };
  if (local_team_id) return { team_id: local_team_id, source: "local", local_team_id };
  return null;
}

async function repositoriesForUser(ctx: { db: any }, userId: Id<"users">) {
  const memberships = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();

  // One row per team and repository: a repository two of the viewer's teams
  // reach lists under each, so every workspace shows what it holds. Keyed by
  // the canonical spelling so a display-case entry and the rows activity
  // wrote are one repository; the first spelling seen is what is shown.
  const found = new Map<string, { repository: string; team_id: Id<"teams">; installed: boolean }>();
  const add = (repository: string, team_id: Id<"teams">, installed: boolean) => {
    const key = `${team_id}|${normalizeRepository(repository)}`;
    if (!normalizeRepository(repository) || found.has(key)) return;
    found.set(key, { repository, team_id, installed });
  };
  // Each installed repository lists under the team it routes to (a person's
  // repository only where they share it).
  const addInstallation = async (installation: any, viewerTeam?: Id<"teams">) => {
    if (installation.suspended_at) return;
    for (const repo of installation.repositories ?? []) {
      const team = await routingTeamForInstallation(ctx, installation, repo.full_name);
      if (!team || (viewerTeam && String(team) !== String(viewerTeam))) continue;
      add(repo.full_name, team, true);
    }
  };
  // The viewer's personal installs list under the team they route to.
  const personal = await ctx.db
    .query("github_app_installations")
    .withIndex("by_scope_user", (q: any) => q.eq("scope_user_id", userId))
    .collect();
  for (const installation of personal) await addInstallation(installation);
  for (const membership of memberships) {
    const installations = await ctx.db
      .query("github_app_installations")
      .withIndex("by_team_id", (q: any) => q.eq("team_id", membership.team_id))
      .collect();

    for (const installation of installations) await addInstallation(installation, membership.team_id);

    // Repositories teammates publish from their own checkouts need no
    // installation at all; they are browsable from the cache the daemon fills.
    const sources = await ctx.db
      .query("repo_sources")
      .withIndex("by_team_id", (q: any) => q.eq("team_id", membership.team_id))
      .collect();
    for (const source of sources) {
      if (source.enabled) add(source.repository, membership.team_id, false);
    }

    // An installation with access to every repository lists none, so the
    // repositories we actually know about are the ones activity has named.
    for (const table of ["pull_requests", "commits"] as const) {
      for (const repository of await teamRepositories(ctx, table, membership.team_id)) {
        add(repository, membership.team_id, false);
      }
    }
  }
  return [...found.values()].sort((a, b) => a.repository.localeCompare(b.repository));
}

export const listRepositories = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUser(ctx);
    return await repositoriesForUser(ctx, userId);
  },
});

/**
 * Actions carry no database and internal queries carry no identity, so the
 * action resolves the caller and passes them in here.
 */
export const repoAccess = internalQuery({
  args: {
    repository: v.string(),
    user_id: v.id("users"),
  },
  handler: async (ctx, args): Promise<BrowseAccess | null> => {
    return await browseAccessForUser(ctx, args.user_id, args.repository);
  },
});

export const repoAccessPublic = internalQuery({
  args: { repository: v.string() },
  handler: async (ctx, args): Promise<{ team_id: Id<"teams">; installation_id: number } | null> => {
    return await installationForRepository(ctx, args.repository);
  },
});

/** Does this viewer have any way to browse this repository? */
export async function canBrowseRepository(ctx: { db: any }, userId: Id<"users">, repository: string): Promise<boolean> {
  return !!(await browseAccessForUser(ctx, userId, repository));
}

export const canBrowse = query({
  args: { repository: v.string() },
  handler: async (ctx, args): Promise<boolean> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return false;
    return await canBrowseRepository(ctx, userId, args.repository);
  },
});

export const getCacheRow = internalQuery({
  args: {
    repository: v.string(),
    kind: v.string(),
    ref: v.string(),
    path: v.string(),
    // The caller's resolved access (CacheScope). Omitted: installation rows only.
    installation: v.optional(v.boolean()),
    local_team_id: v.optional(v.id("teams")),
  },
  handler: async (ctx, args) => {
    return await cacheRowByKey(ctx, args.repository, args.kind, args.ref, args.path, {
      installation: args.installation ?? true,
      ...(args.local_team_id ? { local_team_id: args.local_team_id } : {}),
    });
  },
});

import { INSTALLATION_ONLY, cacheRowByKey, fitCacheContent, isLocalMeta, localWorkspaceOf, scopeOf, type CacheScope } from "./lib/repoCacheScope";
export { cacheRowByKey, fitCacheContent, type CacheScope };

export const upsertCache = internalMutation({
  args: {
    team_id: v.id("teams"),
    repository: v.string(),
    kind: v.string(),
    ref: v.string(),
    path: v.string(),
    sha: v.optional(v.string()),
    content: v.string(),
    size: v.optional(v.number()),
    truncated: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    return await writeCacheRow(ctx, args);
  },
});

/** True when the cached meta row came from GitHub rather than a checkout. */
async function metaFromGitHub(ctx: { db: any }, repository: string): Promise<boolean> {
  const row = await cacheRowByKey(ctx, repository, "meta", "-", "");
  return !!row && !isLocalMeta(row);
}

/** The one cache write: a row is replaced whole under its key, stamped now. */
async function writeCacheRow(
  ctx: { db: any },
  args: { team_id: Id<"teams">; repository: string; kind: string; ref: string; path: string; sha?: string; content: string; size?: number; truncated?: boolean; local_workspace?: string },
) {
  args = { ...args, ...fitCacheContent(args.content, args.size) };
  // A checkout replaces only its own workspace's row; GitHub replaces only GitHub's.
  const sameKey: any[] = await ctx.db
    .query("repo_cache")
    .withIndex("by_key", (q: any) =>
      q.eq("repository", normalizeRepository(args.repository)).eq("kind", args.kind).eq("ref", args.ref).eq("path", args.path))
    .collect();
  const existing = sameKey.find((r) => (r.local_workspace ?? undefined) === args.local_workspace) ?? null;

  const row = {
    team_id: args.team_id,
    repository: normalizeRepository(args.repository),
    kind: args.kind,
    ref: args.ref,
    path: args.path,
    sha: args.sha,
    content: args.content,
    size: args.size,
    truncated: args.truncated,
    fetched_at: Date.now(),
    ...(args.local_workspace ? { local_workspace: args.local_workspace } : {}),
  };

  if (existing) {
    if (row.fetched_at - existing.fetched_at < MINUTE &&
        Object.entries(row).every(([key, value]) => key === "fetched_at" || existing[key] === value)) {
      return existing._id;
    }
    await ctx.db.patch(existing._id, row);
    return existing._id;
  }
  return await ctx.db.insert("repo_cache", row);
}

/** One row as the daemon pushes it: the same key and payload a GitHub refresh would write. */
const localRow = v.object({
  kind: v.string(),
  ref: v.string(),
  path: v.string(),
  sha: v.optional(v.string()),
  content: v.string(),
  size: v.optional(v.number()),
  truncated: v.optional(v.boolean()),
});

/** The kinds a checkout can answer; code search is the one read that needs GitHub. */
const LOCAL_KINDS = new Set(["meta", "branches", "branchdetails", "tags", "readme", "tree", "log", "lastcommits", "blob", "blame", "compare", WORKTREES_KIND]);

/**
 * A checkout's worktrees row (@codecast/shared/contracts worktrees.ts). Every
 * other kind is a fact about the repository, so checkouts agree and share one
 * row. This one is a fact about a machine, so the server keys it: `ref` is the
 * publisher and `path` the checkout root, and two checkouts never overwrite
 * each other. A publish that did not look for running sessions keeps the ones
 * the row already holds.
 */
async function worktreesRowFor(ctx: { db: any }, userId: Id<"users">, teamId: Id<"teams">, repository: string, root: string, content: string) {
  const existing = await cacheRowByKey(ctx, repository, WORKTREES_KIND, userId, root, { installation: false, local_team_id: teamId });
  const previous = existing ? JSON.parse(existing.content) as WorktreesPayload : null;
  return { kind: WORKTREES_KIND, ref: userId as string, path: root, content: JSON.stringify(mergeWorktreesPayload(JSON.parse(content), previous)) };
}

/** How long a failed answer stands before a page asking again re-opens the request. */
const LOCAL_READ_RETRY_MS = 60 * 1000;
/**
 * The same, for a request that carried a GitHub installation: its failure
 * means every checkout declined and GitHub was asked too (fallbackToGitHub),
 * as when the ref was deleted. Re-opening it sends the read to every
 * publishing machine at once, and their declines all rewrite the one row
 * (one deleted branch a page kept asking about every few minutes cost ~2,000
 * conflicting retries in 6h) only to reach GitHub's same answer.
 */
export const GITHUB_READ_RETRY_MS = 10 * 60 * 1000;
/**
 * How long checkouts' declines stand when a read GitHub also refused is asked
 * again. Inside it the re-ask goes to GitHub alone: a checkout that lacked the
 * ref minutes ago still lacks it, and sending the read back to every publisher
 * makes their declines collide on the one row (16 publishers of one repository
 * failed ~70 declines in 6h re-checking two deleted branches every 10 minutes).
 */
export const LOCAL_DECLINE_TTL_MS = 60 * 60 * 1000;

const commitFiles = v.object({
  files: v.array(v.object({
    filename: v.string(),
    status: v.string(),
    additions: v.number(),
    deletions: v.number(),
    changes: v.number(),
    patch: v.optional(v.string()),
  })),
  additions: v.number(),
  deletions: v.number(),
});

/** How long the checkouts get before GitHub is asked instead, when it can be. */
export const LOCAL_READ_GRACE_MS = 10 * 1000;

/** Every open or failed request for one cache key: at most one per team whose checkouts were asked. */
async function readRequestsByKey(ctx: { db: any }, args: { repository: string; kind: string; ref: string; path: string }): Promise<any[]> {
  const repository = normalizeRepository(args.repository);
  return await ctx.db
    .query("repo_read_requests")
    .withIndex("by_key", (q: any) => q.eq("repository", repository).eq("kind", args.kind).eq("ref", args.ref).eq("path", args.path))
    .collect();
}

/**
 * Open (or re-open) the request for one read a checkout must answer. One row
 * per cache key however many pages ask. A recent failure is reported back so
 * the page can say why instead of waiting; an old one is asked again. The
 * fallback installation, when the caller has one, rides on the row so the
 * answer can come from GitHub once the checkouts have had their turn.
 */
export const requestLocalRead = internalMutation({
  args: {
    team_id: v.id("teams"),
    repository: v.string(),
    kind: v.string(),
    ref: v.string(),
    path: v.string(),
    params: v.optional(v.any()),
    requested_by: v.id("users"),
    fallback_installation_id: v.optional(v.number()),
    fallback_team_id: v.optional(v.id("teams")),
  },
  handler: async (ctx, args): Promise<{ failed: boolean; error?: string; github_asked?: boolean; request_id?: Id<"repo_read_requests"> }> => {
    const repository = normalizeRepository(args.repository);
    const now = Date.now();
    // One row per key AND team: a second team asking the same key gets its own
    // request, answered by its own checkouts, instead of re-opening the first
    // team's row (which only that team's publishers ever see).
    const existing = (await readRequestsByKey(ctx, args)).find((r) => String(r.team_id) === String(args.team_id));
    const github_asked = !!existing?.fallback_installation_id;
    if (existing?.status === "failed" && now - existing.updated_at < (github_asked ? GITHUB_READ_RETRY_MS : LOCAL_READ_RETRY_MS)) {
      return { failed: true, error: existing.error ?? "No checkout could answer this read", github_asked };
    }
    const fallback = { fallback_installation_id: args.fallback_installation_id, fallback_team_id: args.fallback_team_id };
    if (existing) {
      const keepDeclines = github_asked && existing.declined_at !== undefined && now - existing.declined_at < LOCAL_DECLINE_TTL_MS;
      const declines = keepDeclines ? {} : { declined_by: undefined, declined_at: undefined };
      await ctx.db.patch(existing._id, { status: "pending", error: undefined, ...declines, params: args.params, requested_by: args.requested_by, ...fallback, updated_at: now });
      return { failed: false, request_id: existing._id };
    }
    const request_id = await ctx.db.insert("repo_read_requests", { ...args, repository, status: "pending", created_at: now, updated_at: now });
    return { failed: false, request_id };
  },
});

export const getReadRequest = internalQuery({
  args: { request_id: v.id("repo_read_requests") },
  handler: async (ctx, args) => await ctx.db.get(args.request_id),
});

/** Close a request GitHub answered, or record that GitHub could not either. */
export const settleReadRequest = internalMutation({
  args: { request_id: v.id("repo_read_requests"), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const request = await ctx.db.get(args.request_id);
    if (!request) return;
    if (args.error === undefined) await ctx.db.delete(request._id);
    else await ctx.db.patch(request._id, { status: "failed", error: args.error.slice(0, 500), updated_at: Date.now() });
  },
});

/**
 * The reads waiting on this daemon: every pending request for a repository
 * one of the caller's enabled checkouts publishes, with the checkout root to
 * answer it from. Several machines may hold the same repository; the first
 * answer wins and the rest find the request gone.
 */
export const pendingLocalReads = query({
  args: { api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) return [];
    const sources = await ctx.db
      .query("repo_sources")
      .withIndex("by_user_root", (q: any) => q.eq("user_id", userId))
      .collect();
    // Every daemon holds this open and almost always nothing waits, so the
    // requests come first, once per repository and team, and whether a checkout
    // still publishes is asked only where one waits. That answer reads the
    // user's row, which every daemon heartbeat writes: asked for each of 800
    // checkouts it re-read 2,500 documents a minute per daemon to say "none".
    const keyOf = (source: any) => `${source.repository}|${source.team_id}`;
    const waiting = new Map<string, Promise<any[]>>();
    const enabled = sources.filter((source: any) => source.enabled);
    for (const source of enabled) {
      if (waiting.has(keyOf(source))) continue;
      waiting.set(keyOf(source), ctx.db
        .query("repo_read_requests")
        .withIndex("by_repository_status_team", (q: any) => q.eq("repository", source.repository).eq("status", "pending").eq("team_id", source.team_id))
        .collect());
    }
    const out: { _id: Id<"repo_read_requests">; repository: string; root: string; kind: string; ref: string; path: string; params: any; created_at: number }[] = [];
    const publishes = new Map<string, Promise<boolean>>();
    for (const source of enabled) {
      const requests = (await waiting.get(keyOf(source))!).filter((request: any) => !request.declined_by?.includes(userId));
      if (!requests.length) continue;
      const team = String(source.team_id);
      if (!publishes.has(team)) publishes.set(team, stillPublishes(ctx, source));
      if (!(await publishes.get(team)!)) continue;
      for (const request of requests) {
        out.push({ _id: request._id, repository: request.repository, root: source.root, kind: request.kind, ref: request.ref, path: request.path, params: request.params ?? {}, created_at: request.created_at });
      }
    }
    return out;
  },
});

/** Why a checkout's diff is not taken for a commit GitHub described. */
const GITHUB_DIFF_ONLY = "GitHub reported this commit, so its diff comes from GitHub, and no GitHub App installation reaches this repository";

/**
 * A daemon's answer to one request: the cache row (written under the
 * request's own key, so a daemon cannot write anywhere it was not asked to),
 * a commit's diff onto the commit row, or the reason it could not answer.
 * Only a daemon that publishes the repository to the request's team may
 * answer, which is the same rule that let its rows in through ingestLocal.
 *
 * A checkout that cannot answer declines rather than fails the request:
 * another publisher may hold the ref. The request fails once every publisher
 * has declined, and then GitHub takes it when the request carries an
 * installation to fall back to.
 */
export const answerLocalRead = mutation({
  args: {
    api_token: v.optional(v.string()),
    request_id: v.id("repo_read_requests"),
    row: v.optional(localRow),
    commit: v.optional(commitFiles),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ ok: boolean; reason?: string }> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");
    const request = await ctx.db.get(args.request_id);
    if (!request) return { ok: false, reason: "gone" };

    const sources = await ctx.db
      .query("repo_sources")
      .withIndex("by_user_root", (q: any) => q.eq("user_id", userId))
      .collect();
    if (!sources.some((s: any) => s.enabled && s.repository === request.repository && s.team_id === request.team_id) || !(await stillPublishes(ctx, { user_id: userId, team_id: request.team_id }))) {
      throw new Error("Forbidden: this checkout does not publish that repository");
    }

    const now = Date.now();
    if (args.error !== undefined) {
      // Every machine publishing the repository answers, most of them as the
      // same person (a laptop and its cloud hosts), and they decline at once.
      // A decline that changes nothing writes nothing: a rewrite here only
      // collides with the other decliners on this one row, and on a request
      // already failed it would hand GitHub the read a second time.
      if (request.status !== "pending" || request.declined_by?.includes(userId)) return { ok: true, reason: "declined" };
      const declined_by = [...new Set([...(request.declined_by ?? []), userId])];
      const declined_at = request.declined_by?.length ? (request.declined_at ?? now) : now;
      const error = args.error.slice(0, 500);
      const publishers = (await localSourcesFor(ctx, request.repository))
        .filter((s: any) => s.team_id === request.team_id)
        .map((s: any) => s.user_id as Id<"users">);
      const everyone = publishers.every((u: Id<"users">) => declined_by.includes(u));
      if (!everyone) {
        await ctx.db.patch(request._id, { declined_by, declined_at, error, updated_at: now });
        return { ok: true, reason: "declined" };
      }
      await ctx.db.patch(request._id, { status: "failed", declined_by, declined_at, error, updated_at: now });
      if (request.fallback_installation_id) await ctx.scheduler.runAfter(0, internal.repos.fallbackToGitHub, { request_id: request._id });
      return { ok: true };
    }
    if (request.kind === "commit") {
      if (!args.commit) throw new Error("A commit request is answered with its files");
      const commit = await commitRowFor(ctx, { sha: request.ref, repository: request.repository, teamId: request.team_id });
      // GitHub described this commit, so its diff comes from GitHub too: the request stays open for the fallback.
      if (commit?.from_github && request.fallback_installation_id) return { ok: false, reason: "github" };
      const written = commit && (await applyCommitFilesTo(ctx, { commit_id: commit._id, ...args.commit, repository: request.repository })).ok;
      // Nothing was written, and no installation can fetch it: the request ends with the reason, so its reader stops waiting.
      if (commit && !written) {
        await ctx.db.patch(request._id, { status: "failed", error: GITHUB_DIFF_ONLY, updated_at: now });
        return { ok: false, reason: "github" };
      }
      await ctx.db.delete(request._id);
      return commit ? { ok: true } : { ok: false, reason: "unknown_commit" };
    }
    if (!args.row) throw new Error("A read request is answered with a row");
    await writeCacheRow(ctx, {
      team_id: request.team_id,
      repository: request.repository,
      kind: request.kind,
      ref: request.ref,
      path: request.path,
      sha: args.row.sha,
      content: args.row.content,
      size: args.row.size,
      truncated: args.row.truncated,
      local_workspace: localWorkspaceOf(request.team_id),
    });
    await ctx.db.delete(request._id);
    return { ok: true };
  },
});

/**
 * A daemon publishing one checkout's git metadata.
 *
 * Who may read the result is decided here, once, by the rule that already
 * decides who sees this person's sessions from this path: the directory team
 * mapping. A path whose sessions are shared with a team publishes to that
 * team; a private path publishes nothing, and the daemon is told so. The
 * repo_sources row records the checkout so the person can turn it off later
 * and so the repository lists for the team.
 *
 * The first page of history also lands in the commits table, so a commit that
 * never passed through GitHub still resolves as a reference (owner/repo@sha)
 * and joins onto history the same way a webhook-recorded one does.
 */
export const ingestLocal = mutation({
  args: {
    api_token: v.optional(v.string()),
    root: v.string(),
    repository: v.string(),
    remote_url: v.optional(v.string()),
    device_label: v.optional(v.string()),
    default_branch: v.optional(v.string()),
    head_sha: v.optional(v.string()),
    rows: v.array(localRow),
    commits: v.optional(v.array(v.object({
      sha: v.string(),
      message: v.string(),
      author_name: v.string(),
      author_email: v.string(),
      timestamp: v.number(),
      files_changed: v.number(),
      insertions: v.number(),
      deletions: v.number(),
      branch: v.optional(v.string()),
      // Sent by CLIs up to 1.1.198 and ignored: they named the checkout's one
      // live session for every commit newer than the last publish, pulled
      // commits included. The reflog path (gitActivity.recordLocal) names the
      // session for commits the checkout made itself.
      conversation_id: v.optional(v.string()),
      // The files the commit touched with their line counts (git log
      // --numstat), so the activity block can read which area it landed on.
      files: v.optional(localCommitFiles),
    }))),
  },
  handler: async (ctx, args): Promise<{ published: boolean; reason?: "private" | "disabled"; rows?: number; commits_created?: number }> => {
    const userId = await getAuthenticatedUserId(ctx, args.api_token);
    if (!userId) throw new Error("Not authenticated");

    const privacy = await resolveCreationPrivacy(ctx, userId, args.root);
    if (!privacy.team_id || privacy.is_private) return { published: false, reason: "private" };
    const teamId = privacy.team_id;
    const repository = normalizeRepository(args.repository);

    const now = Date.now();
    const existing = await ctx.db
      .query("repo_sources")
      .withIndex("by_user_root", (q: any) => q.eq("user_id", userId).eq("root", args.root))
      .first();
    const source = {
      user_id: userId,
      team_id: teamId,
      repository,
      root: args.root,
      remote_url: args.remote_url,
      device_label: args.device_label,
      default_branch: args.default_branch,
      head_sha: args.head_sha,
      enabled: existing?.enabled ?? true,
      last_synced_at: now,
      updated_at: now,
    };
    if (existing) await ctx.db.patch(existing._id, source);
    else await ctx.db.insert("repo_sources", { ...source, created_at: now });
    if (!source.enabled) return { published: false, reason: "disabled" };

    for (const row of args.rows) {
      if (!LOCAL_KINDS.has(row.kind)) continue;
      // A checkout's meta says private and zero of everything, because a
      // checkout cannot know GitHub's side. Once GitHub has answered, that
      // answer stands: the public route opens on it, and the About block reads
      // it, and a checkout's placeholder must not take either away.
      if (row.kind === "meta" && await metaFromGitHub(ctx, repository)) continue;
      const keyed = row.kind === WORKTREES_KIND ? await worktreesRowFor(ctx, userId, teamId, repository, args.root, row.content) : row;
      await writeCacheRow(ctx, { team_id: teamId, repository, ...keyed, local_workspace: localWorkspaceOf(teamId) });
    }

    let created = 0;
    for (const commit of args.commits ?? []) {
      const { conversation_id: _ignored, ...fields } = commit;
      const result = await upsertLocalCommit(ctx, { userId, teamId, repository, root: args.root, commit: fields });
      if (result.created) created++;
    }
    return { published: true, rows: args.rows.length, commits_created: created };
  },
});

/** A commit as the daemon describes it: the commits-table fields a checkout can supply. */
export type LocalCommitFields = {
  sha: string;
  message: string;
  author_name: string;
  author_email: string;
  timestamp: number;
  files_changed: number;
  insertions: number;
  deletions: number;
  branch?: string;
  files?: Array<{ filename: string; additions: number; deletions: number }>;
};

/**
 * One commit from a checkout into the commits table, once. The publish pass and
 * the activity tailer both land here, so a commit reported twice (or by a
 * webhook first) stays one row.
 *
 * The session comes from the commit's own Codecast-Session trailer first: the
 * session wrote it at commit time, so it replaces an earlier guess on the row
 * when conversationFromSessionTrailer allows (the caller may link it, and the
 * row's current session is the same person's). Without one, a session claimed by the daemon is written only
 * when it belongs to the caller; a row that had no session learns one, a row
 * that has one keeps it.
 *
 * A commit seen only in a harness scratch checkout (isHarnessScratch) links
 * to no session. Seen again on a real branch, it takes that branch and links
 * the ordinary way.
 */
export async function upsertLocalCommit(
  ctx: { db: any },
  args: { userId: Id<"users">; teamId: Id<"teams">; repository: string; root?: string; commit: LocalCommitFields; claimedConversationId?: string },
): Promise<{ commit_id: Id<"commits">; created: boolean; conversation_id?: Id<"conversations"> }> {
  const repository = normalizeRepository(args.repository);
  // numstat carries no status; the commits row wants GitHub's file shape.
  const { files: numstat, ...commit } = args.commit;
  const files = numstat?.map((f) => ({ ...f, status: "modified", changes: f.additions + f.deletions }));
  // The repository is this checkout's word, so only the team's own row, or one
  // this person's session recorded, is this commit. Another team's row for the
  // same sha is neither read nor touched.
  const dup = await commitRowFor(ctx, { sha: args.commit.sha, repository, teamId: args.teamId, userId: args.userId });
  const scratch = isHarnessScratch({ branch: args.commit.branch, root: args.root });
  const fromTrailer = scratch ? undefined : await conversationFromSessionTrailer(ctx, dup?.from_github ? dup.message : args.commit.message, {
    userId: args.userId,
    teamId: args.teamId,
    current: dup?.conversation_id,
  });
  let conversationId: Id<"conversations"> | undefined = fromTrailer;
  if (!scratch && !conversationId && args.claimedConversationId) {
    const id = ctx.db.normalizeId("conversations", args.claimedConversationId);
    const conv = id ? await ctx.db.get(id) : null;
    if (conv && conv.user_id === args.userId) conversationId = id;
  }
  if (conversationId) await makePermanent(ctx, conversationId, "commit");
  if (dup) {
    // A row that had no session learns one; a row that had no file list
    // (a push webhook from before file lists were stored) learns the checkout's.
    const patch: Record<string, any> = {};
    if (fromTrailer ? dup.conversation_id !== fromTrailer : conversationId && !dup.conversation_id) patch.conversation_id = conversationId;
    if (!dup.from_github && !dup.files?.length && files?.length) patch.files = files;
    if (!scratch && args.commit.branch && isHarnessScratch({ branch: dup.branch })) patch.branch = args.commit.branch;
    if (Object.keys(patch).length) {
      await ctx.db.patch(dup._id, patch);
      await markCommitDirty(ctx, dup._id);
    }
    return { commit_id: dup._id, created: false, conversation_id: fromTrailer ?? dup.conversation_id ?? conversationId };
  }
  const commit_id = await ctx.db.insert("commits", {
    ...commit,
    ...(files?.length ? { files } : {}),
    repository,
    team_id: args.teamId,
    ...(conversationId ? { conversation_id: conversationId } : {}),
  });
  await markCommitDirty(ctx, commit_id);
  return { commit_id, created: true, conversation_id: conversationId };
}

/** Cached repository content is disposable: anything a week old is refetched. */
export const pruneRepoCache = internalMutation({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const cutoff = Date.now() - 7 * 24 * 60 * MINUTE;

    // Ordered by fetched_at and bounded at the cutoff, so the sweep reads only
    // rows it is about to delete. The unordered scan this replaces walked the
    // table in creation order: a row created long ago but refreshed every day
    // sits at the head forever, so every sweep re-read the same live rows and
    // the genuinely stale ones further in were never reached.
    const expired = await ctx.db
      .query("repo_cache")
      .withIndex("by_fetched", (q) => q.lt("fetched_at", cutoff))
      // Ascending is already the default, said out loud because the whole point
      // is to take the OLDEST first: a limited sweep that took an arbitrary
      // slice would leave the worst rows for a next run that never picks them.
      .order("asc")
      .take(args.limit ?? 500);

    for (const row of expired) await ctx.db.delete(row._id);
    return { deleted: expired.length, scanned: expired.length };
  },
});

// ── The refresh actions ──
//
// Every kind is one entry in refreshSpec (lib/repoRefreshSpec.ts): where it is cached and how it is
// fetched. Two callers walk that table — the viewer-facing ensure actions
// below, and the public route, which is the same refresh through a different
// credential. Adding a kind means adding one case, not a second copy of the
// caching, the freshness rule and the upsert.

const specArgs = {
  ref: v.optional(v.string()),
  path: v.optional(v.string()),
  page: v.optional(v.number()),
  per_page: v.optional(v.number()),
  author: v.optional(v.string()),
  recursive: v.optional(v.boolean()),
  base: v.optional(v.string()),
  head: v.optional(v.string()),
  q: v.optional(v.string()),
  state: v.optional(v.string()),
  paths: v.optional(v.array(v.string())),
  tree_ref: v.optional(v.string()),
};

/** The way the caller may browse a repository: an installation, or a teammate's published checkout. */
async function requireRepoAccess(ctx: any, repository: string): Promise<BrowseAccess> {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new Error("Unauthorized");

  const access: BrowseAccess | null = await ctx.runQuery(internal.repos.repoAccess, { repository, user_id: userId });
  if (!access) throw new Error(`Nobody has connected ${repository}: no GitHub App installation covers it and no teammate publishes a checkout of it`);
  return access;
}

/**
 * Ask the checkouts publishing a repository for one read, on the viewer's
 * behalf. Returns `requested` when the request is open and a daemon will
 * answer, or `failed` with the reason when the checkouts declined it recently.
 * With an installation to fall back to, GitHub is scheduled to answer once
 * the grace window passes with the request still open.
 */
async function askCheckouts(
  ctx: any,
  access: { team_id: Id<"teams">; installation_id?: number; local_team_id?: Id<"teams"> },
  read: { repository: string; kind: string; ref: string; path: string; params?: SpecParams },
): Promise<{ requested: boolean; error?: string; github_asked?: boolean }> {
  const userId = await getAuthUserId(ctx);
  if (!userId) throw new Error("Unauthorized");
  const request = await ctx.runMutation(internal.repos.requestLocalRead, {
    team_id: access.local_team_id ?? access.team_id,
    repository: read.repository, kind: read.kind, ref: read.ref, path: read.path, params: read.params ?? {},
    requested_by: userId,
    ...(access.installation_id ? { fallback_installation_id: access.installation_id, fallback_team_id: access.team_id } : {}),
  });
  if (request.failed) return { requested: false, error: request.error, github_asked: request.github_asked };
  if (access.installation_id && request.request_id) {
    await ctx.scheduler.runAfter(LOCAL_READ_GRACE_MS, internal.repos.fallbackToGitHub, { request_id: request.request_id });
  }
  return { requested: true };
}

/** Fetch one cache row from GitHub and write it, stamped with the installation's team. */
async function fillFromGitHub(
  ctx: any,
  repository: string,
  access: { team_id: Id<"teams">; installation_id?: number },
  spec: Refresh,
): Promise<void> {
  const result = await spec.fetch(await installationToken(ctx, access));
  await ctx.runMutation(internal.repos.upsertCache, {
    team_id: access.team_id,
    repository,
    kind: spec.kind,
    ref: spec.ref,
    path: spec.path,
    sha: result.sha,
    content: JSON.stringify(result.payload),
    size: result.size,
    truncated: result.truncated,
  });
}

/**
 * Refresh one cache row if it has gone stale, using already-resolved access.
 * The access decision happens above this, which is what lets the viewer path
 * and the public path share one body.
 *
 * A checkout that publishes the repository is asked first for every kind it
 * can answer; a stale row still paints while it works. GitHub answers when no
 * checkout publishes the repository, when the checkouts declined this read,
 * or — through the request's fallback — when they do not answer in time.
 */
async function fillCache(
  ctx: any,
  repository: string,
  access: { team_id: Id<"teams">; installation_id?: number; local_team_id?: Id<"teams"> },
  spec: Refresh,
  params: SpecParams = {},
): Promise<{ cached: boolean; requested?: boolean }> {
  const cached = await ctx.runQuery(internal.repos.getCacheRow, {
    repository,
    kind: spec.kind,
    ref: spec.ref,
    path: spec.path,
    ...scopeOf(access),
  });
  // A checkout's meta is a placeholder (private, no counts); when GitHub can
  // answer, it is asked however fresh that placeholder is, and only GitHub is.
  const placeholder = spec.kind === "meta" && !!access.installation_id && isLocalMeta(cached);
  if (!placeholder && isFresh(cached, Date.now())) return { cached: true };

  const checkoutCanAnswer = !placeholder && !!access.local_team_id && LOCAL_KINDS.has(spec.kind);
  if (checkoutCanAnswer) {
    const asked = await askCheckouts(ctx, access, { repository, kind: spec.kind, ref: spec.ref, path: spec.path, params });
    if (asked.requested) return { cached: !!cached, requested: true };
    // GitHub already had this read and refused it; asking again only spends the installation's rate limit.
    if (!access.installation_id || asked.github_asked) {
      if (cached) return { cached: true };
      throw new Error(asked.error);
    }
  }
  if (!access.installation_id) {
    if (cached) return { cached: true };
    throw new Error("This read needs the GitHub App; a checkout cannot answer it");
  }

  await fillFromGitHub(ctx, repository, access, spec);
  return { cached: false };
}

/**
 * GitHub answering a read the checkouts did not.
 *
 * Runs on the grace timer armed when the request was opened, and again the
 * moment the last publisher declines. Whichever fires first does the work;
 * the other finds the request gone. A request that was answered meanwhile is
 * left alone, and one already failed with no installation stays failed.
 */
export const fallbackToGitHub = internalAction({
  args: { request_id: v.id("repo_read_requests") },
  handler: async (ctx, args): Promise<void> => {
    const request = await ctx.runQuery(internal.repos.getReadRequest, { request_id: args.request_id });
    if (!request || !request.fallback_installation_id || !request.fallback_team_id) return;
    const access = { team_id: request.fallback_team_id, installation_id: request.fallback_installation_id, local_team_id: request.team_id };
    try {
      if (request.kind === "commit") {
        await fetchCommitFromGitHub(ctx, request.repository, request.ref, access);
      } else {
        await fillFromGitHub(ctx, request.repository, access, refreshSpec(ctx, request.repository, request.kind, request.params ?? {}));
      }
      await ctx.runMutation(internal.repos.settleReadRequest, { request_id: request._id });
    } catch (e) {
      const local = request.error ? `${request.error}; ` : "";
      await ctx.runMutation(internal.repos.settleReadRequest, { request_id: request._id, error: `${local}${(e as Error)?.message ?? String(e)}` });
    }
  },
});

async function ensureCached(ctx: any, repository: string, spec: Refresh, params: SpecParams): Promise<{ cached: boolean; requested?: boolean }> {
  return await fillCache(ctx, repository, await requireRepoAccess(ctx, repository), spec, params);
}

/** One ensure action per kind, so the client keeps naming what it wants. */
function ensureAction(kind: string) {
  return action({
    args: { repository: v.string(), ...specArgs },
    handler: async (ctx, args): Promise<{ cached: boolean; requested?: boolean }> => {
      const { repository, ...params } = args;
      return await ensureCached(ctx, repository, refreshSpec(ctx, repository, kind, params), params);
    },
  });
}

export const ensureBranches = ensureAction("branches");
export const ensureBranchDetails = ensureAction("branchdetails");
export const ensureMeta = ensureAction("meta");
export const ensureTags = ensureAction("tags");
export const ensureReadme = ensureAction("readme");
export const ensureTree = ensureAction("tree");
export const ensureBlob = ensureAction("blob");
export const ensureLog = ensureAction("log");
export const ensureBlame = ensureAction("blame");
export const ensureLastCommits = ensureAction("lastcommits");
export const ensureCompare = ensureAction("compare");
export const ensureSearch = ensureAction("search");
export const ensurePulls = ensureAction("pulls");

/**
 * The same refresh, reached without a viewer.
 *
 * Internal only: the public HTTP route calls it after it has established that
 * the repository is public, and nothing else may. The credential comes from
 * whichever installation covers the repository rather than from the caller,
 * because on this path there is no caller.
 */
export const ensureCachedPublic = internalAction({
  args: { repository: v.string(), kind: v.string(), ...specArgs },
  handler: async (ctx, args): Promise<{ cached: boolean; installed: boolean }> => {
    const access = await ctx.runQuery(internal.repos.repoAccessPublic, { repository: args.repository });
    if (!access) return { cached: false, installed: false };

    const spec = refreshSpec(ctx, args.repository, args.kind, args);
    return { ...(await fillCache(ctx, args.repository, access, spec)), installed: true };
  },
});

/**
 * What the public route knows about a repository's visibility.
 *
 * `known` false means nothing has ever been cached and the route must refresh
 * before it can answer; `stale` means the answer is older than the route
 * trusts. Reporting both separately is what keeps "never seen" from being
 * silently treated as "public".
 */
export const repoVisibility = internalQuery({
  args: { repository: v.string() },
  handler: async (ctx, args): Promise<{ known: boolean; private: boolean; stale: boolean }> => {
    const row = await cacheRowByKey(ctx, args.repository, "meta", "-", "");
    // A checkout's row is not an answer about visibility, only a placeholder
    // until GitHub is asked, which `stale` makes the route do.
    if (!row || isLocalMeta(row)) return { known: false, private: true, stale: true };

    const meta = JSON.parse(row.content);
    return {
      known: true,
      private: meta?.private !== false,
      stale: Date.now() - row.fetched_at >= META_VISIBILITY_TTL,
    };
  },
});

/**
 * A cache row read with no identity at all.
 *
 * Deliberately joins nothing. Every viewer-facing query below enriches its
 * answer with what codecast knows — sessions, tasks, pull requests — and none
 * of that may leave through a route that never asked who is reading.
 */
export const publicRead = internalQuery({
  args: { repository: v.string(), kind: v.string(), ref: v.string(), path: v.string() },
  handler: async (ctx, args) => {
    const row = await cacheRowByKey(ctx, args.repository, args.kind, args.ref, args.path);
    if (!row) return null;
    return { ...JSON.parse(row.content), _fetched_at: row.fetched_at, _stale: !isFresh(row, Date.now()) };
  },
});

/**
 * What a page waiting on a checkout may learn: the read is still open, or it
 * failed and why. Named the way the page asked for it (the same args as its
 * ensure), keyed here the way the request was. Null once it is answered (the
 * row it asked for is the answer) or was never asked.
 */
export const readRequestStatus = query({
  args: { repository: v.string(), kind: v.string(), ...specArgs },
  handler: async (ctx, args): Promise<{ status: "pending" | "failed"; error?: string } | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const { repository, kind, ...params } = args;
    for (const request of await readRequestsByKey(ctx, { repository, kind, ...cacheKeyFor(kind, params) })) {
      if (await isTeamMember(ctx, userId, request.team_id)) return { status: request.status, error: request.error };
    }
    return null;
  },
});

// ── The reads ──

async function readCache(ctx: any, repository: string, kind: string, ref: string, path: string) {
  const userId = await requireUser(ctx);
  const access = await browseAccessForUser(ctx, userId, repository);
  if (!access) return null;

  const row = await cacheRowByKey(ctx, repository, kind, ref, path, scopeOf(access));
  if (!row) return null;

  return {
    ...JSON.parse(row.content),
    _fetched_at: row.fetched_at,
    _stale: !isFresh(row, Date.now()),
  };
}

/**
 * Fill in one commit's diff, once.
 *
 * A commit ingested from a push has no patch in it, so the commit page has
 * nothing to render. This fetches the diff and writes it onto the commit row
 * rather than into repo_cache: a sha never moves, so the answer is permanent
 * and every reader of that commit benefits, not just the page that asked.
 *
 * A sha with no commit row is reported rather than invented. The row is created
 * by ingest, which knows the provenance that decides who may read it. A row that
 * came from a transcript and never learned its remote is still filled in, and
 * learns the remote in the process.
 */
export const ensureCommitFiles = action({
  args: { repository: v.string(), sha: v.string() },
  handler: async (ctx, args): Promise<{ fetched: boolean; reason?: string }> => {
    const access = await requireRepoAccess(ctx, args.repository);

    const state = await ctx.runQuery(internal.commits.commitFilesState, {
      repository: args.repository,
      sha: args.sha,
      team_ids: commitTeams(access),
    });
    if (!state) return { fetched: false, reason: "unknown_commit" };
    if (state.has_files) return { fetched: false, reason: "already_present" };
    // The checkout that made the commit has its diff whether or not the commit
    // was ever pushed, so it is asked first; the commit row updates itself when
    // the answer lands, and GitHub takes over if no checkout answers. A commit
    // GitHub described is never filled in by a checkout.
    if (access.local_team_id && !(state.from_github && access.installation_id)) {
      const asked = await askCheckouts(ctx, access, { repository: args.repository, kind: "commit", ref: args.sha, path: "" });
      if (asked.requested) return { fetched: false, reason: "requested" };
      if (!access.installation_id) throw new Error(asked.error);
    }
    if (!access.installation_id) throw new Error("This read needs the GitHub App; no checkout publishes this repository");

    await fetchCommitFromGitHub(ctx, args.repository, args.sha, access);
    return { fetched: true };
  },
});

/**
 * The plain read for a kind: same key rules as its ensure, one line each.
 * Only the two kinds that join codecast's own rows are written out below.
 */
function readAction(kind: string) {
  return query({
    args: { repository: v.string(), ...specArgs },
    handler: async (ctx, args) => {
      const { ref, path } = cacheKeyFor(kind, args);
      return await readCache(ctx, args.repository, kind, ref, path);
    },
  });
}

export const getBranches = readAction("branches");
export const getBranchDetails = readAction("branchdetails");
export const getMeta = readAction("meta");
export const getTags = readAction("tags");
export const getReadme = readAction("readme");
export const getTree = readAction("tree");
export const getBlob = readAction("blob");
export const getBlame = readAction("blame");
export const getLastCommits = readAction("lastcommits");

/**
 * The sessions behind a file's blame: session blame for the source viewer.
 *
 * Reads the cached git blame and the cached file, and joins each commit sha
 * to the session that made it (commits table, stored commit hashes, subject
 * and time). Lines from recent commits are also matched by text against the
 * edits sessions made to the file, which names the session that WROTE a line
 * even when another one committed it. Edits are stored under the absolute
 * path of the checkout they happened in, so the roots teammates publish for
 * this repository are the paths tried.
 */
export const getBlameSessions = query({
  args: { repository: v.string(), ref: v.string(), path: v.string() },
  handler: async (ctx, args) => {
    const { ref, path } = cacheKeyFor("blame", args);
    const blame = await readCache(ctx, args.repository, "blame", ref, path);
    if (!blame) return null;
    const userId = await requireUser(ctx);
    // The conversation cache rides along for the public projection only; a Map
    // is not a query result.
    const access = await browseAccessForUser(ctx, userId, args.repository);
    const { conversations: _conversations, ...resolution } = await blameSessionsFor(ctx, userId, args.repository, ref, path, blame, access ? scopeOf(access) : INSTALLATION_ONLY);
    return resolution;
  },
});

/**
 * The join behind session blame, for whichever viewer is asking. The signed in
 * query above hands it the viewer; the public route (repoSessions) hands it
 * nobody and reduces the answer afterwards. `blame` is the cached git blame
 * row, already read under the caller's own access rule.
 */
export async function blameSessionsFor(
  ctx: any,
  viewer: BlameViewer,
  repository: string,
  ref: string,
  path: string,
  blame: { ranges?: { start_line: number; end_line: number; sha: string; message?: string; committed_at?: number; session?: string }[] },
  scope: CacheScope = INSTALLATION_ONLY,
) {
  const caches = newResolveCaches();
  const ranges = blame.ranges ?? [];
  const bySha = new Map<string, { sha: string; summary?: string; author_time?: number; session?: string }>();
  for (const r of ranges) {
    // The commit's own Codecast-Session trailer (the blame reader keeps it on the
    // range; the message is only a subject), when it has one, outranks every guess.
    if (!bySha.has(r.sha)) bySha.set(r.sha, { sha: r.sha, summary: r.message?.split("\n")[0], author_time: r.committed_at || undefined, session: r.session ?? extractSessionTrailer(r.message) ?? undefined });
  }
  const resolved = await resolveCommitSessions(ctx, viewer, [...bySha.values()], caches);

  const blobRow = await cacheRowByKey(ctx, repository, "blob", ref, path, scope);
  const blob = blobRow ? JSON.parse(blobRow.content) : null;
  const lines: string[] = typeof blob?.content === "string" && !blob.truncated ? blob.content.split("\n") : [];
  const blamed = ranges.flatMap((r) =>
    lines.slice(r.start_line - 1, r.end_line).map((text) => ({ text, authorMs: r.committed_at || undefined })),
  );
  const wanted = contentLinesToMatch(blamed, Date.now()).map((l) => ({ text: l.t, deadline: l.d }));

  const roots = (await localSourcesFor(ctx, repository)).map((s: any) => String(s.root).replace(/\/+$/, ""));
  const filePaths = [...new Set(roots)].map((root) => `${root}/${path}`);
  const linesBySha = overlapLinesBySha(
    ranges.flatMap((r) => lines.slice(r.start_line - 1, r.end_line).map((text) => ({ sha: r.sha, text, authorMs: r.committed_at || undefined }))),
    Date.now(),
  );
  await inferCommitsByOverlap(ctx, viewer, filePaths, [...bySha.values()].map((d) => ({ ...d, lines: linesBySha.get(d.sha) })), resolved, caches);
  const lineMatches = wanted.length > 0 ? await matchFileLines(ctx, viewer, filePaths, wanted, caches) : [];

  return { by_sha: resolved, line_matches: lineMatches, algorithm_version: BLAME_ALGORITHM_VERSION, conversations: caches.conversations };
}
/**
 * Every checkout of a repository the viewer's teams publish, each with its
 * worktrees and the person whose machine it is on. No ensure action stands
 * behind this read: no GitHub call can answer it, and the daemons push the
 * row on their own whenever a worktree changes.
 */
export const getWorktrees = query({
  args: { repository: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    if (!(await browseAccessForUser(ctx, userId, args.repository))) return null;
    const rows = await ctx.db
      .query("repo_cache")
      .withIndex("by_key", (q) => q.eq("repository", normalizeRepository(args.repository)).eq("kind", WORKTREES_KIND))
      .collect();
    const checkouts = [];
    for (const row of rows) {
      if (!(await isTeamMember(ctx, userId, row.team_id))) continue;
      const ownerId = ctx.db.normalizeId("users", row.ref);
      const owner = ownerId ? await ctx.db.get(ownerId) : null;
      checkouts.push({
        ...(JSON.parse(row.content) as WorktreesPayload),
        owner: owner ? { _id: owner._id, name: owner.name, image: owner.image } : null,
        mine: row.ref === userId,
      });
    }
    return { checkouts: checkouts.sort((a, b) => Number(b.mine) - Number(a.mine) || b.at - a.at) };
  },
});

export const getCompare = readAction("compare");
export const getSearch = readAction("search");

/** Teams a page of history looks a commit up in, one read each per commit. */
const LOG_TEAMS = 8;

/**
 * A page of history, with each commit already joined to what codecast knows
 * about it: the session that wrote it, the tasks it names, the pull request it
 * belongs to. The page renders links straight from this, with no second pass.
 */
export const getLog = query({
  args: {
    repository: v.string(),
    ref: v.string(),
    path: v.optional(v.string()),
    page: v.optional(v.number()),
    author: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const { ref, path } = cacheKeyFor("log", args);
    const cached = await readCache(ctx, args.repository, "log", ref, path);
    if (!cached) return null;
    const userId = await requireUser(ctx);

    const repository = normalizeRepository(args.repository);
    const commits = [];
    const findCommit = finderWithin(PAGE_BYTES);
    const teamIds = (await teamIdsOfPerson(ctx, userId)).slice(0, LOG_TEAMS);
    for (const commit of cached.commits ?? []) {
      const readable = async (c: Doc<"commits">) => c.repository === repository && (await canAccessCommit(ctx, userId, c));
      // The viewer's own teams first: the rest of a sha's rows are anybody's to write, and can use up what is read of it.
      let row: Doc<"commits"> | null = null;
      for (const teamId of teamIds) row ??= await findCommit(teamSha(ctx, teamId, shaIs(commit.sha)), readable);
      row ??= await findCommit(everyTeamsSha(ctx, shaIs(commit.sha)), readable);

      const tasks = [];
      for (const taskId of row?.task_ids ?? []) {
        const task = await ctx.db.get(taskId);
        if (task && await canAccessTask(ctx, userId, task)) {
          tasks.push({ _id: task._id, short_id: task.short_id, title: task.title });
        }
      }

      let session = null;
      if (row?.conversation_id) {
        const conversation = await ctx.db.get(row.conversation_id);
        if (conversation && await canAccessConversation(ctx, userId, conversation)) {
          session = { _id: conversation._id, title: conversation.title };
        }
      }

      commits.push({
        ...commit,
        conversation_id: session?._id ?? null,
        session,
        tasks,
        pr_number: row?.pr_number ?? null,
      });
    }

    return { ...cached, commits };
  },
});

/**
 * A page of pull requests, each joined to what codecast knows about it.
 *
 * GitHub's own list answers the pull request; the codecast row answers what is
 * happening to it here — which session is shepherding it, what the folded
 * review and checks state is. Both come back in one read, so the page needs no
 * second pass, and a pull request codecast has never seen simply carries none
 * of it.
 */
export const getPulls = query({
  args: { repository: v.string(), state: v.optional(v.string()), page: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const { ref, path } = cacheKeyFor("pulls", args);
    const cached = await readCache(ctx, args.repository, "pulls", ref, path);
    if (!cached) return null;
    const userId = await requireUser(ctx);

    const pulls = [];
    for (const pull of cached.pulls ?? []) {
      const candidates = await ctx.db
        .query("pull_requests")
        .withIndex("by_repository_number", (q) =>
          q.eq("repository", normalizeRepository(args.repository)).eq("number", pull.number))
        .collect();
      let row = null;
      for (const candidate of candidates) {
        if (await canAccessPullRequest(ctx, userId, candidate)) {
          row = candidate;
          break;
        }
      }
      const conversation = row?.shepherd_conversation_id ? await ctx.db.get(row.shepherd_conversation_id) : null;
      const conversationId = conversation && await canAccessConversation(ctx, userId, conversation)
        ? conversation._id : null;

      pulls.push({
        ...pull,
        conversation_id: conversationId,
        shepherd_enabled: row?.shepherd_enabled ?? null,
        shepherd_state: row?.shepherd_state ?? null,
        checks_state: row?.checks_state ?? null,
        review_decision: row?.review_decision ?? null,
      });
    }

    return { ...cached, pulls };
  },
});
