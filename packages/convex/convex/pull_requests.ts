import { v } from "convex/values";
import { internalMutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { getAuthUserId } from "@convex-dev/auth/server";
import { requireUser } from "./lib/auth";
import { commitRecordedBy, isConversationLinkable, normalizeRepository } from "./lib/gitRefs";
import { patchPullRequest } from "./prShepherd";
import { noteNews, pullNews } from "./lib/githubNews";
import { releaseWaiting } from "./lib/waitsForPull";
import { autoMergeValidator } from "./githubPrPayload";
import { changeForPull } from "./lib/codeChangePull";
import { authorFieldsToWrite, pullRequestAuthorFields } from "./lib/pullRequestAuthorFields";
import { moveRowPartFields, PR_LIST_PARTS, rowPartFields, withPrParts } from "./lib/prParts";
import { prCommitValidator, prFileValidator } from "./lib/prPartValidators";
import { scheduleTakeover } from "./lib/watchedPrSchedule";
import { linkPullRequestSessions, pullRequestsLinkedToConversation, syncPullRequestSessions, SESSION_CARD_MAX_SESSIONS, SESSION_CARD_PR_FIELDS } from "./lib/prSessions";
import {
  canAccessConversation,
  canAccessPullRequest,
  requireTeamMembership,
} from "./lib/access";

/**
 * A merge is the one pull request moment the team feed carries, and it must be
 * recorded exactly once no matter which path saw the merge: the periodic sync,
 * the state patch, or the closed webhook. All three call this, so the rule for
 * "did it just merge" lives in one place.
 */
export async function recordPRMergedActivity(
  ctx: any,
  pr: {
    _id: any;
    team_id: any;
    number: number;
    title: string;
    repository: string;
    head_ref?: string;
    author_github_username: string;
    author_github_id?: string;
  },
  previousState: string | undefined,
  nextState: string,
  authorGithubId?: string | number | null,
): Promise<boolean> {
  if (previousState === "merged" || nextState !== "merged") return false;
  // A webhook's own id wins, else the one the row stored: a row alone still names the person by id.
  const actorUserId = await resolveActorUserIdForTeam(ctx, pr.team_id, pr.author_github_username, authorGithubId ?? pr.author_github_id);
  if (!actorUserId) return false;
  await ctx.scheduler.runAfter(0, internal.teamActivity.recordTeamActivity, {
    team_id: pr.team_id,
    actor_user_id: actorUserId,
    event_type: "pr_merged" as const,
    title: `Merged PR #${pr.number}: ${pr.title}`,
    description: pr.repository,
    related_pr_id: pr._id,
    metadata: {
      git_branch: pr.head_ref,
    },
  });
  return true;
}

/**
 * A pull request that just left "open" (merged or closed): ask for the sessions committed to it to be judged
 * (prSessionClear.ts). The close webhook does the same on its own; every other writer of the state calls this, so a
 * session held on a pull request that ended without a webhook is still picked up. A run is harmless twice: its links
 * carry a stamp.
 */
export async function scheduleClearOnPrEnd(ctx: any, prId: any, previousState: string | undefined, nextState: string | undefined): Promise<void> {
  if (previousState !== "open" || !nextState || nextState === "open") return;
  await ctx.scheduler.runAfter(0, (internal as any).prSessionClear.clearForClosedPr, { pr: prId });
}

// More rows than this sharing one login or id is not a case worth walking: the first rows decide.
const LOGIN_MATCH_CAP = 10;

/**
 * The codecast user behind a GitHub login, when they are a member of the team.
 *
 * A login is not an identity: after a rename its old name can belong to someone else. With the numeric GitHub id
 * (a webhook payload carries it) the person is the team member whose `github_id` equals it, and a row with that
 * login but a different stored id is never them. A row with the login and no stored id (an older account) counts
 * only when no row anywhere holds the id. Without an id (a stored pull request keeps only the login) every row
 * with the login is considered, and when team members with different `github_id`s share it the answer is null, not
 * a guess. Rows that agree on the id (or all lack one) are one person, such as the placeholder GitHub org sync makes
 * and the row they later sign in with: the one with an email wins, since it is the one that owns sessions.
 */
export async function resolveActorUserIdForTeam(
  ctx: any,
  teamId: any,
  githubUsername: string,
  githubId?: string | number | null,
) {
  const id = githubId === undefined || githubId === null || githubId === "" ? null : String(githubId);
  const inTeam = async (userId: any) =>
    !!(await ctx.db
      .query("team_memberships")
      .withIndex("by_user_team", (q: any) => q.eq("user_id", userId).eq("team_id", teamId))
      .first());

  if (id) {
    const byId = await ctx.db
      .query("users")
      .withIndex("by_github_id", (q: any) => q.eq("github_id", id))
      .take(LOGIN_MATCH_CAP);
    const idMembers: any[] = [];
    for (const user of byId) if (await inTeam(user._id)) idMembers.push(user);
    if (idMembers.length > 0) return (idMembers.find((u) => u.email) ?? idMembers[0])._id;
    if (byId.length > 0) return null;
  }

  const byLogin: any[] = await ctx.db
    .query("users")
    .withIndex("by_github_username", (q: any) => q.eq("github_username", githubUsername))
    .take(LOGIN_MATCH_CAP);
  const members: any[] = [];
  for (const user of byLogin) {
    if (id && user.github_id) continue;
    if (await inTeam(user._id)) members.push(user);
  }
  if (members.length === 0) return null;
  if (new Set(members.map((u) => String(u.github_id ?? ""))).size > 1) return null;
  return (members.find((u) => u.email) ?? members[0])._id;
}

export const create = internalMutation({
  args: {
    team_id: v.id("teams"),
    github_pr_id: v.number(),
    repository: v.string(),
    number: v.number(),
    title: v.string(),
    body: v.string(),
    state: v.union(
      v.literal("open"),
      v.literal("closed"),
      v.literal("merged")
    ),
    author_github_username: v.string(),
    author_github_id: pullRequestAuthorFields.author_github_id,
    linked_session_ids: v.array(v.id("conversations")),
  },
  handler: async (ctx, args) => {
    const prId = await ctx.db.insert("pull_requests", {
      team_id: args.team_id,
      github_pr_id: args.github_pr_id,
      repository: normalizeRepository(args.repository),
      number: args.number,
      title: args.title,
      body: args.body,
      state: args.state,
      author_github_username: args.author_github_username,
      ...(args.author_github_id ? { author_github_id: args.author_github_id } : {}),
      linked_session_ids: args.linked_session_ids,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    await syncPullRequestSessions(ctx, (await ctx.db.get(prId))!);
    await releaseWaiting(ctx, args.repository, args.number);
    await scheduleTakeover(ctx, { _id: prId, repository: normalizeRepository(args.repository), number: args.number });
    return prId;
  },
});

/**
 * The quiet upsert for a pull request learned from GitHub's LIST api rather
 * than from a webhook: the backfill that runs when the App lands on an account
 * or gains repositories (githubApp.backfillInstallationPulls). It records no
 * "opened" activity and fires no trigger, because the pull request was opened
 * in the past and only became visible to this workspace now; the webhook path
 * (githubWebhooks.matchPRToConversation) owns those moments. A merge seen here
 * still lands in the feed, since it is the one event a list can prove.
 */
/** Record whether the team's GitHub App served this pull request (lib/prAppAccess); undefined clears it. */
export const setGithubAppAccess = internalMutation({
  args: { pr_id: v.id("pull_requests"), state: v.optional(v.union(v.literal("none"), v.literal("failing"))) },
  handler: async (ctx, args) => {
    const pr = await ctx.db.get(args.pr_id);
    if (pr && pr.github_app_access !== args.state) await ctx.db.patch(args.pr_id, { github_app_access: args.state });
  },
});

export const syncPRFromGitHub = internalMutation({
  args: {
    team_id: v.id("teams"),
    github_pr_id: v.number(),
    repository: v.string(),
    number: v.number(),
    title: v.string(),
    body: v.string(),
    state: v.union(
      v.literal("open"),
      v.literal("closed"),
      v.literal("merged")
    ),
    author_github_username: v.string(),
    author_github_id: pullRequestAuthorFields.author_github_id,
    // The caller read GitHub with the team's installation token, so the App serves this repository now.
    app_served: v.optional(v.boolean()),
    author_avatar_url: v.optional(v.string()),
    head_ref: v.optional(v.string()),
    head_repository: v.optional(v.string()),
    default_branch: v.optional(v.string()),
    base_ref: v.optional(v.string()),
    head_sha: v.optional(v.string()),
    base_sha: v.optional(v.string()),
    draft: v.optional(v.boolean()),
    requested_reviewers: v.optional(v.array(v.string())),
    labels: v.optional(v.array(v.object({ name: v.string(), color: v.optional(v.string()) }))),
    assignees: v.optional(v.array(v.string())),
    auto_merge: v.optional(autoMergeValidator),
    created_at: v.number(),
    updated_at: v.number(),
    merged_at: v.optional(v.number()),
    closed_at: v.optional(v.number()),
    merge_commit_sha: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ pr_id: Id<"pull_requests">; created: boolean }> => {
    const existing = await ctx.db
      .query("pull_requests")
      .withIndex("by_github_pr_id", (q) => q.eq("github_pr_id", args.github_pr_id))
      .first();

    // The login and the id travel together. A write with no id leaves a stored pair alone.
    const author = authorFieldsToWrite(existing, args.author_github_username, args.author_github_id);
    const fields = {
      title: args.title,
      body: args.body,
      state: args.state,
      ...author,
      author_avatar_url: args.author_avatar_url,
      head_ref: args.head_ref,
      ...(args.head_repository ? { head_repository: args.head_repository } : {}),
      base_ref: args.base_ref,
      head_sha: args.head_sha,
      base_sha: args.base_sha,
      draft: args.draft,
      requested_reviewers: args.requested_reviewers,
      labels: args.labels,
      assignees: args.assignees,
      ...(args.auto_merge !== undefined ? { auto_merge: args.auto_merge } : {}),
      updated_at: args.updated_at,
      merged_at: args.merged_at,
      closed_at: args.closed_at,
      ...(args.merge_commit_sha ? { merge_commit_sha: args.merge_commit_sha.toLowerCase() } : {}),
    };

    const news = { about: pullNews(args.github_pr_id), said_at: args.updated_at, state: args.state === "open" ? "open" : "closed" };
    // An open one gets its code change here too (changes.md CH7): the webhook that opens one never comes for these.
    const follow = async (id: Id<"pull_requests">): Promise<void> => {
      const pr = (await ctx.db.get(id))!;
      await changeForPull(ctx, pr, await resolveActorUserIdForTeam(ctx, pr.team_id, pr.author_github_username, pr.author_github_id), { default_branch: args.default_branch });
    };

    if (existing) {
      if (args.app_served && existing.github_app_access) await ctx.db.patch(existing._id, { github_app_access: undefined });
      // A webhook may have moved the row past what the list says (a merge that
      // landed between the list call and this write); never rewind it. Newer
      // news can leave the row untouched (a reopening whose close is still to
      // come), so its time alone does not say.
      if (existing.updated_at > args.updated_at || (await noteNews(ctx, news)).old) {
        // Newer than the list, but a row without the id still gets it, with the login it was listed under.
        if (!existing.author_github_id && args.author_github_id) await ctx.db.patch(existing._id, author);
        if (!existing.head_repository && args.head_repository && existing.head_ref === args.head_ref) await ctx.db.patch(existing._id, { head_repository: args.head_repository });
        await follow(existing._id);
        return { pr_id: existing._id, created: false };
      }
      const previousState = existing.state;
      await patchPullRequest(ctx, existing._id, fields);
      await recordPRMergedActivity(
        ctx,
        { ...existing, ...args, ...author, _id: existing._id, team_id: existing.team_id },
        previousState,
        args.state,
      );
      await scheduleClearOnPrEnd(ctx, existing._id, previousState, args.state);
      await follow(existing._id);
      return { pr_id: existing._id, created: false };
    }

    await noteNews(ctx, news);
    const { head_sha, base_sha, ...rowFields } = fields;
    const prId = await ctx.db.insert("pull_requests", {
      ...rowFields,
      author_github_username: args.author_github_username,
      team_id: args.team_id,
      github_pr_id: args.github_pr_id,
      repository: normalizeRepository(args.repository),
      number: args.number,
      linked_session_ids: [],
      pr_comment_posted: false,
      created_at: args.created_at,
    });
    // The head goes in where every head does, which brings the checks heard of it. Nothing is told: the webhook owns that.
    await patchPullRequest(ctx, prId, { head_sha, base_sha, updated_at: args.updated_at });
    await releaseWaiting(ctx, args.repository, args.number);
    await follow(prId);
    await scheduleTakeover(ctx, { _id: prId, repository: normalizeRepository(args.repository), number: args.number });
    return { pr_id: prId, created: true };
  },
});

// A pull request carries at most this many commits' worth of session lookups.
const COMMIT_LINK_CAP = 100;

/**
 * Link, at the committed tier, every session whose own commit is on the pull
 * request: the session whose edit row names the sha, else the one the commit
 * row was attributed to. Only sessions the pull request may show are linked,
 * by the same rule a branch match uses (lib/gitRefs.isConversationLinkable).
 */
async function linkCommittingSessions(ctx: any, prId: Id<"pull_requests">, shas: string[], authorGithubId?: string): Promise<Id<"conversations">[]> {
  const pr = await ctx.db.get(prId);
  if (!pr) throw new Error(`PR with id ${prId} not found`);
  const authorId = await resolveActorUserIdForTeam(ctx, pr.team_id, pr.author_github_username, authorGithubId ?? pr.author_github_id);
  const found = new Map<string, Id<"conversations">>();
  for (const sha of shas.slice(0, COMMIT_LINK_CAP)) {
    const commit = await ctx.db.query("commits").withIndex("by_sha", (q: any) => q.eq("sha", sha)).first();
    const id = (await commitRecordedBy(ctx, sha)) ?? commit?.conversation_id;
    if (!id || found.has(String(id))) continue;
    const conv = await ctx.db.get(id);
    if (conv && (await isConversationLinkable(ctx, conv, { userId: authorId, teamId: pr.team_id }))) found.set(String(id), id);
  }
  const after = await linkPullRequestSessions(ctx, prId, [...found.values()], "committed");
  return after?.linked_session_ids ?? pr.linked_session_ids;
}

export const linkPRToSession = internalMutation({
  args: {
    pr_id: v.id("pull_requests"),
    commit_shas: v.array(v.string()),
  },
  handler: async (ctx, args) => linkCommittingSessions(ctx, args.pr_id, args.commit_shas),
});

export const listPRsForTeam = query({
  args: {
    team_id: v.id("teams"),
    repository: v.optional(v.string()),
    state: v.optional(
      v.union(v.literal("open"), v.literal("closed"), v.literal("merged"))
    ),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    await requireTeamMembership(ctx, userId, args.team_id);
    let prs = await ctx.db
      .query("pull_requests")
      .withIndex("by_team_id", (q) => q.eq("team_id", args.team_id))
      .collect();

    if (args.repository) {
      const repository = normalizeRepository(args.repository);
      prs = prs.filter((pr) => pr.repository === repository);
    }

    if (args.state) {
      prs = prs.filter((pr) => pr.state === args.state);
    }

    prs.sort((a, b) => b.updated_at - a.updated_at);

    if (args.limit) {
      prs = prs.slice(0, args.limit);
    }

    return await Promise.all(prs.map((pr) => withPrParts(ctx, pr, PR_LIST_PARTS)));
  },
});

/** The row for `owner/repo#number`, before any access check. */
async function pullRequestByNumber(ctx: any, repository: string, number: number) {
  return await ctx.db
    .query("pull_requests")
    .withIndex("by_repository_number", (q: any) => q.eq("repository", normalizeRepository(repository)).eq("number", number))
    .first();
}

export const getPRByNumber = query({
  args: {
    repository: v.string(),
    number: v.number(),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const pr = await pullRequestByNumber(ctx, args.repository, args.number);
    return pr && (await canAccessPullRequest(ctx, userId, pr)) ? await withPrParts(ctx, pr) : undefined;
  },
});

/**
 * One pull request for a reference surface (an inline pill, a shared-object
 * card, `cast link`): by Convex id, or by repository and number — the two
 * halves of the `owner/repo#482` reference. Null, never a throw, when the row
 * is missing or not the caller's to see, so a reference degrades to the text
 * it was written as.
 */
export const webGet = query({
  args: {
    id: v.optional(v.id("pull_requests")),
    repository: v.optional(v.string()),
    number: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const pr = args.id
      ? await ctx.db.get(args.id)
      : args.repository && args.number !== undefined
        ? await pullRequestByNumber(ctx, args.repository, args.number)
        : null;
    if (!pr || !(await canAccessPullRequest(ctx, userId, pr))) return null;
    return await withPrParts(ctx, pr);
  },
});

export const getPRById = query({
  args: {
    pr_id: v.id("pull_requests"),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const pr = await ctx.db.get(args.pr_id);
    if (!pr) return null;
    const membership = await ctx.db
      .query("team_memberships")
      .withIndex("by_user_team", (q) => q.eq("user_id", userId).eq("team_id", pr.team_id))
      .first();
    return membership ? await withPrParts(ctx, pr, PR_LIST_PARTS) : null;
  },
});

export const updatePRCommits = internalMutation({
  args: {
    pr_id: v.id("pull_requests"),
    commits: v.array(prCommitValidator),
    // The author's numeric GitHub id from the webhook payload, which the stored login cannot stand in for.
    author_github_id: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const pr = await ctx.db.get(args.pr_id);
    if (!pr) return;
    const strip = await moveRowPartFields(ctx, pr, { commits: args.commits });
    const count = pr.commits_count !== args.commits.length ? { commits_count: args.commits.length } : {};
    if (Object.keys(strip).length || Object.keys(count).length) await ctx.db.patch(args.pr_id, { ...strip, ...count });
    await linkCommittingSessions(ctx, args.pr_id, args.commits.map((c) => c.sha), args.author_github_id);
  },
});

// A document holds at most 1 MiB. Each patch is capped at 50 KB when fetched,
// but a 100-file PR's patches sum past that with its commits and checks, and
// the whole files write was refused (13 times in 6h, 2026-11-23). Patches are
// kept in GitHub's order while they fit the room the rest of the row leaves;
// a file whose patch does not fit keeps its counts and goes without one, as
// GitHub sends large files.
const PR_ROW_BYTES = 1024 * 1024 - 64 * 1024;

export function fitFilePatches<F extends { patch?: string }>(files: F[], rest: Record<string, unknown>): F[] {
  const utf8 = new TextEncoder();
  const size = (value: unknown) => utf8.encode(JSON.stringify(value)).length;
  const bare = files.map(({ patch: _patch, ...file }) => file as F);
  let room = PR_ROW_BYTES - size(rest) - size(bare);
  return files.map((file, i) => {
    if (file.patch === undefined) return file;
    const bytes = size(file.patch) + 10;
    if (bytes > room) return bare[i];
    room -= bytes;
    return file;
  });
}

export const updatePRFiles = internalMutation({
  args: {
    pr_id: v.id("pull_requests"),
    files: v.array(prFileValidator),
    additions: v.number(),
    deletions: v.number(),
    changed_files: v.number(),
    commits_count: v.number(),
    base_ref: v.optional(v.string()),
    state: v.optional(v.union(
      v.literal("open"),
      v.literal("closed"),
      v.literal("merged")
    )),
    merged_at: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const pr = await ctx.db.get(args.pr_id);
    if (!pr) {
      throw new Error(`PR with id ${args.pr_id} not found`);
    }

    const updates: any = {
      files: fitFilePatches(args.files, { ...pr, files: undefined }),
      additions: args.additions,
      deletions: args.deletions,
      changed_files: args.changed_files,
      commits_count: args.commits_count,
      files_synced_at: Date.now(),
      updated_at: Date.now(),
    };

    if (args.base_ref) {
      updates.base_ref = args.base_ref;
    }
    if (args.state) {
      updates.state = args.state;
    }
    if (args.merged_at) {
      updates.merged_at = args.merged_at;
    }

    await patchPullRequest(ctx, args.pr_id, updates);
    await scheduleClearOnPrEnd(ctx, args.pr_id, pr.state, args.state);
    return args.pr_id;
  },
});

export const updatePRState = internalMutation({
  args: {
    github_pr_id: v.number(),
    state: v.union(
      v.literal("open"),
      v.literal("closed"),
      v.literal("merged")
    ),
    merged_at: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const pr = await ctx.db
      .query("pull_requests")
      .withIndex("by_github_pr_id", (q) => q.eq("github_pr_id", args.github_pr_id))
      .first();

    if (!pr) {
      return null;
    }

    const previousState = pr.state;
    await patchPullRequest(ctx, pr._id, {
      state: args.state,
      merged_at: args.merged_at,
      updated_at: Date.now(),
    });

    await recordPRMergedActivity(ctx, pr, previousState, args.state);
    await scheduleClearOnPrEnd(ctx, pr._id, previousState, args.state);

    return pr._id;
  },
});

/** Fills pull_request_sessions from every row's linked_session_ids, a page at a time. */
export const backfillPullRequestSessions = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("pull_requests")
      .paginate({ cursor: args.cursor ?? null, numItems: 25 });
    for (const pr of page.page) await syncPullRequestSessions(ctx, pr);
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.pull_requests.backfillPullRequestSessions, {
        cursor: page.continueCursor,
      });
    }
    return { synced: page.page.length, done: page.isDone };
  },
});

/**
 * Moves every row's behind_by, base_sha, checks, files and commits into
 * pull_request_parts and strips them from the row (lib/prParts.ts), a page at
 * a time. Paced: a moved row costs about twice its size in writes (the parts
 * plus the slimmer row), and these rows reach 185 KB, so the defaults keep the
 * run near 0.4 MB/s against a 4 MiB/s write limit. Idempotent; a row already
 * moved is only read. A dry run (the default) counts one page.
 *   packages/convex/run.sh pull_requests:movePartsOffRows '{"dryRun": false}'
 */
export const movePartsOffRows = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    pageSize: v.optional(v.number()),
    delayMs: v.optional(v.number()),
    dryRun: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ scanned: number; moved: number; done: boolean }> => {
    const pageSize = args.pageSize ?? 4;
    const dryRun = args.dryRun ?? true;
    const page = await ctx.db.query("pull_requests").paginate({ cursor: args.cursor ?? null, numItems: pageSize });
    let moved = 0;
    for (const row of page.page) {
      if (!Object.keys(rowPartFields(row)).length) continue;
      moved++;
      if (dryRun) continue;
      await ctx.db.patch(row._id, await moveRowPartFields(ctx, row));
    }
    if (!page.isDone && !dryRun) {
      await ctx.scheduler.runAfter(args.delayMs ?? 2000, internal.pull_requests.movePartsOffRows, {
        cursor: page.continueCursor, pageSize, delayMs: args.delayMs, dryRun: false,
      });
    }
    return { scanned: page.page.length, moved, done: page.isDone };
  },
});

export const getPRsForConversation = query({
  args: {
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation) return [];
    if (!(await canAccessConversation(ctx, userId, conversation))) return [];

    const visible = [];
    for (const pr of await pullRequestsLinkedToConversation(ctx, args.conversation_id)) {
      if (await canAccessPullRequest(ctx, userId, pr)) visible.push(await withPrParts(ctx, pr, PR_LIST_PARTS));
    }
    return visible;
  },
});

const SESSION_CARD_LINKS_PER_SESSION = 10;
const SESSION_CARD_LINKS_SCANNED = 30;
const SESSION_CARD_READ_BUDGET = 8 * 1024 * 1024;
const SESSION_CARD_MAX_PRS = 80;

/**
 * The pull requests the inbox cards draw as chips, for the sessions the
 * client names, best first (the ones it lists): each session's links out of
 * pull_request_sessions, with their tier, and each linked pull request as
 * the fields a chip draws (SESSION_CARD_PR_FIELDS), never its patches or the
 * other sessions it links. Only pull requests of the viewer's teams, and
 * their links, come back.
 */
export const sessionCardPRs = query({
  args: { conversation_ids: v.array(v.string()) },
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const ids = [...new Set(args.conversation_ids.slice(0, SESSION_CARD_MAX_SESSIONS))];
    const member = new Map<string, boolean>();
    const readable = async (pr: { team_id: Id<"teams"> }) => {
      const key = String(pr.team_id);
      if (!member.has(key)) member.set(key, await canAccessPullRequest(ctx, userId, pr));
      return member.get(key)!;
    };
    const links: { _id: Id<"pull_request_sessions">; pull_request_id: Id<"pull_requests">; conversation_id: Id<"conversations">; tier: "observed" | "committed" }[] = [];
    const pullRequests = new Map<string, Record<string, unknown>>();
    const denied = new Set<string>();
    let readBytes = 0;
    const utf8 = new TextEncoder();
    // The sessions this answer speaks for: the links of theirs it carries are
    // the links the client should hold. The client prunes only these, so a
    // session skipped for the caps never loses what it had.
    const answered: string[] = [];
    for (const raw of ids) {
      const id = ctx.db.normalizeId("conversations", raw);
      if (!id) continue;
      // No read of the conversation itself: it is patched on every message,
      // and having it in the read set re-ran this whole query each time. A
      // link is shown only for a pull request the viewer's team owns, which
      // is what getPRsForTimeline already shows with its linked sessions.
      const rows = await ctx.db
        .query("pull_request_sessions")
        .withIndex("by_conversation", (q) => q.eq("conversation_id", id))
        .order("desc")
        .take(SESSION_CARD_LINKS_SCANNED);
      // Past its first links, a session keeps its committed links before the
      // ones it only sat on the branch of; newest first within each.
      const kept = [...rows.filter((r) => r.tier === "committed"), ...rows.filter((r) => r.tier !== "committed")].slice(0, SESSION_CARD_LINKS_PER_SESSION);
      const fresh = new Set(kept.map((row) => String(row.pull_request_id)).filter((key) => !pullRequests.has(key) && !denied.has(key))).size;
      // Over the cap: this session waits (unanswered, so nothing of it is
      // pruned); a later one with fewer new pull requests may still fit.
      if (pullRequests.size + fresh > SESSION_CARD_MAX_PRS) continue;

      // A pull request row with its patches reaches 1 MB, and the whole read
      // is capped (16 MiB): past half of it, reading stops, and the session
      // it stopped in stays unanswered (its links so far are kept, none pruned).
      let stopped = false;
      for (const row of kept) {
        const key = String(row.pull_request_id);
        if (denied.has(key)) continue;
        if (!pullRequests.has(key)) {
          if (readBytes > SESSION_CARD_READ_BUDGET) { stopped = true; break; }
          const pr = await ctx.db.get(row.pull_request_id);
          if (pr) readBytes += utf8.encode(JSON.stringify(pr)).length;
          if (!pr || !(await readable(pr))) { denied.add(key); continue; }
          const slim: Record<string, unknown> = {};
          for (const field of SESSION_CARD_PR_FIELDS) if (pr[field] !== undefined) slim[field] = pr[field];
          pullRequests.set(key, slim);
        }
        links.push({ _id: row._id, pull_request_id: row.pull_request_id, conversation_id: row.conversation_id, tier: row.tier ?? "observed" });
      }
      if (stopped) break;
      // A session cut to its first links is answered for exactly those: the
      // client keeps what was sent and drops the rest, as the server does.
      answered.push(String(id));
    }
    return { links, pull_requests: [...pullRequests.values()], answered };
  },
});

const TIMELINE_READ_BUDGET = 8 * 1024 * 1024;

export const getPRsForTimeline = query({
  args: {
    repository: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const limit = args.limit ?? 50;
    const userId = await requireUser(ctx);
    const memberships = await ctx.db
      .query("team_memberships")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .collect();
    // Each team's newest `limit`, merged: reading every PR a team has ran out of
    // memory or time on large teams (~900 failures in 6h, 2026-11-10).
    const repository = args.repository ? normalizeRepository(args.repository) : undefined;
    // A row with its patches reaches 1 MB: the rows go out as list rows (the
    // store keeps files, commits and checks in pullRequestDetails, fed by the
    // PR page), and reading stops at a budget under the 16 MiB read cap. Full
    // rows overran the 8 MiB return limit ~1,200 times in 6h (2026-11-23).
    let readBytes = 0;
    const utf8 = new TextEncoder();
    const teams = new Set(memberships.map((m) => String(m.team_id)));
    const prs = new Map<string, Record<string, any>>();
    // Every row read counts against the budget, kept or not. Returns whether it was kept.
    const keep = (pr: Record<string, any>) => {
      readBytes += utf8.encode(JSON.stringify(pr)).length;
      if (!teams.has(String(pr.team_id))) return false;
      const { files: _files, commits: _commits, checks: _checks, ...row } = pr;
      prs.set(String(pr._id), row);
      return true;
    };
    const overBudget = () => readBytes > TIMELINE_READ_BUDGET;

    if (repository) {
      // One repository reads only its own rows: its open PRs, then its newest
      // by number. Filtering a team's newest by repository read every PR of
      // the team's other repositories first, and those rows went uncounted:
      // 1,598 rows and 100 MB per call, 128 failures in an hour (2026-11-25).
      const open = ctx.db.query("pull_requests").withIndex("by_repository_state", (q: any) => q.eq("repository", repository).eq("state", "open"));
      for await (const pr of open) { keep(pr); if (overBudget()) break; }
      const newest = ctx.db.query("pull_requests").withIndex("by_repository_number", (q: any) => q.eq("repository", repository)).order("desc");
      let taken = 0;
      if (!overBudget()) for await (const pr of newest) { if (keep(pr)) taken++; if (taken >= limit || overBudget()) break; }
    } else {
      for (const membership of memberships) {
        const newest = ctx.db
          .query("pull_requests")
          .withIndex("by_team_updated", (q: any) => q.eq("team_id", membership.team_id))
          .order("desc");
        let taken = 0;
        for await (const pr of newest) { keep(pr); if (++taken >= limit || overBudget()) break; }
        if (overBudget()) break;
      }
    }

    const rows = [...prs.values()].sort((a, b) => b.updated_at - a.updated_at);
    // One repository's answer holds every open PR it read, past `limit` (its newest loop already stopped at `limit`):
    // the Deploys page lists each one, and drops a row it held as open that the answer lacks (it closed).
    return await Promise.all((repository ? rows : rows.slice(0, limit)).map((pr) => withPrParts(ctx, pr, PR_LIST_PARTS)));
  },
});
