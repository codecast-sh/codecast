import { mutation, query, internalAction, internalQuery, internalMutation } from "./functions";
import { v } from "convex/values";
import { githubTokenFor } from "./lib/sealedPlaces";
import { Doc, Id } from "./_generated/dataModel";
import { internal, api } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { canAccessConversation, canAccessCommit, makePermanent, temporaryRowOf } from "./lib/access";
import { isConversationTeamVisible } from "./privacy";
import { markCommitDirty } from "./lib/changesDirty";
import { verifyApiToken } from "./apiTokens";
import { extractRepoFromRemoteUrl, normalizeRepository } from "@codecast/shared/contracts";
import { commitRowFor, commitRowsForPerson, shaIs, shaStarts } from "./lib/commitRows";
import { commitCarriesDiffs } from "@codecast/shared/contracts/commitDiffs";

export const addCommit = mutation({
  args: {
    conversation_id: v.optional(v.id("conversations")),
    sha: v.string(),
    message: v.string(),
    author_name: v.string(),
    author_email: v.string(),
    timestamp: v.number(),
    files_changed: v.number(),
    insertions: v.number(),
    deletions: v.number(),
    repository: v.optional(v.string()),
    pr_number: v.optional(v.number()),
    files: v.optional(v.array(v.object({
      filename: v.string(),
      status: v.string(),
      additions: v.number(),
      deletions: v.number(),
      changes: v.number(),
      patch: v.optional(v.string()),
    }))),
  },
  handler: async (ctx, args) => {
    // Public mutation that writes into a caller-supplied conversation's
    // timeline and schedules team-activity and insight generation against it.
    // Without these checks anyone could fabricate commits in another user's
    // session and trigger billed work on it.
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    // A row is read through its session or its team. This call names no team, so without a session it would write a row
    // nobody can read, and another on every call.
    if (!args.conversation_id) throw new Error("A commit is recorded on the session that made it: name its conversation_id");
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) {
      throw new Error("No access to that conversation");
    }

    // Lookups find commits by the start of their sha, so a made-up one would stand among the commits it shares it with.
    if (!/^[0-9a-f]{40}$/.test(args.sha)) throw new Error("A commit is recorded under its full sha, 40 hex characters");

    // The commit is already recorded when the caller can read a row of it that is this session's, its team's or no
    // team's; the same sha on another team's row, or on one the caller cannot read, is not this one.
    const existing = (await accessibleCommits(ctx, userId, await commitRowsForPerson(ctx, userId, shaIs(args.sha))))
      .find((c) => !c.team_id || String(c.team_id) === String(conversation.team_id) || String(c.conversation_id) === String(args.conversation_id));
    if (existing) return existing._id;

    await makePermanent(ctx, args.conversation_id, "commit");
    const commitId = await ctx.db.insert("commits", {
      conversation_id: args.conversation_id,
      sha: args.sha,
      message: args.message,
      author_name: args.author_name,
      author_email: args.author_email,
      timestamp: args.timestamp,
      files_changed: args.files_changed,
      insertions: args.insertions,
      deletions: args.deletions,
      repository: normalizeRepository(args.repository),
      pr_number: args.pr_number,
      files: args.files,
    });

    if (args.conversation_id) {
      const conversation = await ctx.db.get(args.conversation_id);
      if (conversation) {
        if (conversation.team_id && await isConversationTeamVisible(ctx, conversation)) {
          await ctx.scheduler.runAfter(0, internal.teamActivity.recordTeamActivity, {
            team_id: conversation.team_id,
            actor_user_id: userId,
            event_type: "commit_pushed" as const,
            title: args.message.split('\n')[0],
            description: args.repository,
            related_conversation_id: args.conversation_id,
            related_commit_sha: args.sha,
            metadata: {
              files_changed: args.files_changed,
              insertions: args.insertions,
              deletions: args.deletions,
            },
          });
        }

        if (!(await ctx.runQuery(internal.jobLag.optionalWorkSkipped, {}))) {
          await ctx.scheduler.runAfter(0, internal.sessionInsights.generateSessionInsight, {
            conversation_id: args.conversation_id,
            reason: "commit",
          });
        }
      }
    }

    return commitId;
  },
});

/** The CLI stamps a Codecast-Session trailer on a commit on the person's own machine, long before a push tells the
 *  server. It calls this as it stamps, so a temporary session whose id is now written into git history stops being
 *  temporary at once: nothing may point at a deleted session. A session of anyone else's, or one that does not
 *  exist, answers the same as one that was never temporary, so the call reveals nothing. */
export const markSessionCommitted = mutation({
  args: { conversation_id: v.string(), api_token: v.optional(v.string()) },
  handler: async (ctx, args): Promise<{ permanent: boolean }> => {
    const userId = (await getAuthUserId(ctx)) ?? (args.api_token ? (await verifyApiToken(ctx, args.api_token))?.userId : null);
    if (!userId) throw new Error("Not authenticated");
    const id = ctx.db.normalizeId("conversations", args.conversation_id);
    const conv = id ? await ctx.db.get(id) : null;
    if (!conv || String(conv.user_id) !== String(userId)) return { permanent: false };
    // A session that was never temporary has no row to turn permanent. The trailer is stamped before anything is pushed, so
    // it is recorded as a permanent row: marking the session temporary later is refused, as for any trace.
    if (!(await temporaryRowOf(ctx, conv._id))) {
      const now = Date.now();
      await ctx.db.insert("temporary_sessions", { user_id: conv.user_id, conversation_id: conv._id, session_id: conv.session_id, phase: "permanent", created_at: now, permanent_at: now, permanent_reason: "commit", notice_seen_at: now, never_temporary: true });
      return { permanent: false };
    }
    return { permanent: await makePermanent(ctx, conv._id, "commit") };
  },
});

export const linkCommitToSession = mutation({
  args: {
    commit_sha: v.string(),
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Not authenticated");
    const target = await ctx.db.get(args.conversation_id);
    if (!target || !(await canAccessConversation(ctx, userId, target))) {
      throw new Error("No access to that conversation");
    }

    // Linking a commit lets the session's readers read it, so the caller must
    // already read it. One they cannot read answers like one that is not there.
    const [commit] = await accessibleCommits(ctx, userId, await commitRowsForPerson(ctx, userId, shaIs(args.commit_sha)));
    if (!commit) {
      throw new Error(`Commit with sha ${args.commit_sha} not found`);
    }
    // Repointing a commit that already belongs to a conversation requires
    // access to the one it is leaving, not just the one it is joining.
    if (commit.conversation_id) {
      const current = await ctx.db.get(commit.conversation_id);
      if (current && !(await canAccessConversation(ctx, userId, current))) {
        throw new Error("No access to that commit");
      }
    }

    await makePermanent(ctx, args.conversation_id, "commit");
    await ctx.db.patch(commit._id, {
      conversation_id: args.conversation_id,
    });
    await markCommitDirty(ctx, commit._id);

    return commit._id;
  },
});

// `commits` rows carry files[].patch — the actual source diff — so every read
// below must be authenticated. NOTE: the table has no user_id/team_id column,
// and syncRepositoryCommits creates rows with no conversation_id, so a row's
// owner is only reachable when conversation_id is set. Rows without one cannot
// be attributed and are withheld (fail closed). Giving `commits` an owner
// column is the real fix; until then these read as "signed in, and either the
// row is yours by conversation or it is not served".
// The author's address stays in the row (git history holds it too) and is not in any answer: no screen draws it, and
// a teammate who hides theirs must not read it here (#602).
const withoutAddress = <T extends { author_email?: string }>({ author_email: _address, ...rest }: T): Omit<T, "author_email"> => rest;

export async function accessibleCommits<
  T extends { conversation_id?: Id<"conversations">; team_id?: Id<"teams">; author_email?: string },
>(
  ctx: Parameters<typeof canAccessCommit>[0],
  userId: Id<"users">,
  commits: T[],
): Promise<Omit<T, "author_email">[]> {
  // A repository's commits arrive in long runs that share one session or one
  // team, so the verdict is cached per provenance pair instead of being derived
  // again for every row.
  const verdict = new Map<string, boolean>();
  const out: Omit<T, "author_email">[] = [];
  for (const c of commits) {
    const key = `${c.conversation_id ?? ""}|${c.team_id ?? ""}`;
    if (!verdict.has(key)) verdict.set(key, await canAccessCommit(ctx, userId, c));
    if (verdict.get(key)) out.push(withoutAddress(c));
  }
  return out;
}

export const getCommitsForConversation = query({
  args: {
    conversation_id: v.id("conversations"),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || !(await canAccessConversation(ctx, userId, conversation))) return [];

    const commits = await ctx.db
      .query("commits")
      .withIndex("by_conversation_id", (q) =>
        q.eq("conversation_id", args.conversation_id)
      )
      .collect();

    return commits.sort((a, b) => b.timestamp - a.timestamp).map(withoutAddress);
  },
});

export const getCommitBySha = query({
  args: {
    sha: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    return shownRow(await accessibleCommits(ctx, userId, await commitRowsForPerson(ctx, userId, shaIs(args.sha))));
  },
});

/**
 * One commit for a reference surface (an inline pill, a shared-object card,
 * `cast link`): by Convex id, or by sha — full or abbreviated — with the
 * repository as a tie-breaker, the two halves of the `owner/repo@1a2b3c4`
 * reference. An abbreviated sha is a prefix walk (commitRowsForPerson). Null,
 * never a throw, when nothing matches or the caller may not read it.
 */
export const webGet = query({
  args: {
    id: v.optional(v.id("commits")),
    repository: v.optional(v.string()),
    sha: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    if (args.id) {
      const commit = await ctx.db.get(args.id);
      return commit ? (await accessibleCommits(ctx, userId, [commit]))[0] ?? null : null;
    }
    return args.sha ? await commitBySha(ctx, userId, args.sha, args.repository) : null;
  },
});

/**
 * Which of a commit's readable rows a page shows. A reader in two teams may
 * read a row of each, and a diff is filled in on one of them
 * (repos.ensureCommitFiles), so the row that has it stands for the commit the
 * first row names.
 */
function shownRow<T extends { sha: string; files?: Doc<"commits">["files"] }>(rows: T[]): T | null {
  return rows.find((r) => r.sha === rows[0].sha && commitCarriesDiffs(r.files)) ?? rows[0] ?? null;
}

/**
 * The commit a full or abbreviated sha names, if `userId` may read it. A
 * transcript-written commit may carry no repository; the sha alone still
 * names it. A row that names a different repository does not.
 */
export async function commitBySha(ctx: any, userId: Id<"users">, rawSha: string, rawRepository?: string): Promise<any | null> {
  const sha = rawSha.trim().toLowerCase();
  if (!sha) return null;
  const repository = rawRepository ? normalizeRepository(rawRepository) : undefined;
  const candidates = await commitRowsForPerson(ctx, userId, shaStarts(sha));
  const named: Doc<"commits">[] = candidates.filter((c: any) => !repository || !c.repository || c.repository === repository);
  return shownRow(await accessibleCommits(ctx, userId, named));
}

/**
 * The commits either side of one, in this repository's history.
 *
 * The commit page's arrows. A row carries no parent list, so "next" and
 * "previous" are the nearest commits by time on the same branch when the
 * commit names one, and the nearest in the repository otherwise. Each side
 * walks a short window of the index, which keeps the answer to two small rows
 * (sha, subject, branch) and never loads a patch.
 */
export const neighbours = query({
  args: {
    repository: v.string(),
    sha: v.string(),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const repository = normalizeRepository(args.repository);
    const rows = (await commitRowsForPerson(ctx, userId, shaIs(args.sha))).filter((c) => c.repository === repository);
    const [commit] = await accessibleCommits(ctx, userId, rows);
    if (!commit) return null;

    const WINDOW = 12;
    const side = async (direction: "newer" | "older") => {
      const rows = await ctx.db
        .query("commits")
        .withIndex("by_repository_timestamp", (q) =>
          direction === "newer"
            ? q.eq("repository", repository).gt("timestamp", commit.timestamp)
            : q.eq("repository", repository).lt("timestamp", commit.timestamp),
        )
        .order(direction === "newer" ? "asc" : "desc")
        .take(WINDOW);
      const allowed = await accessibleCommits(ctx, userId, rows);
      const pick =
        (commit.branch && allowed.find((c) => c.branch === commit.branch)) || allowed[0];
      return pick ? { sha: pick.sha, message: pick.message, branch: pick.branch ?? null } : null;
    };

    return { newer: await side("newer"), older: await side("older") };
  },
});

export const getCommitsByRepository = query({
  args: {
    repository: v.string(),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return [];
    const commits = await ctx.db
      .query("commits")
      .withIndex("by_repository", (q) => q.eq("repository", normalizeRepository(args.repository)))
      .collect();

    commits.sort((a, b) => b.timestamp - a.timestamp);
    const allowed = await accessibleCommits(ctx, userId, commits);

    if (args.limit) {
      return allowed.slice(0, args.limit);
    }

    return allowed;
  },
});

export const clearMyGitHubData = mutation({
  args: {},
  handler: async (ctx) => {
    const userId = await getAuthUserId(ctx);
    if (!userId) {
      throw new Error("Not authenticated");
    }

    const conversations = await ctx.db
      .query("conversations")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .collect();

    let commitsDeleted = 0;
    for (const conversation of conversations) {
      const commits = await ctx.db
        .query("commits")
        .withIndex("by_conversation_id", (q) => q.eq("conversation_id", conversation._id))
        .collect();
      for (const commit of commits) {
        await ctx.db.delete(commit._id);
        commitsDeleted++;
      }
    }

    return { commitsDeleted };
  },
});

// REMOVED: clearAllCommits — an argument-less public mutation that deleted the
// entire commits table for every user. Convex exports every public function, so
// it was callable by anyone with the deployment URL and had no caller in the
// repo. `clearMyGitHubData` above covers the legitimate case, scoped to the
// authenticated user's own conversations.

export const getActiveRepositoriesForUser = internalQuery({
  args: {
    user_id: v.id("users"),
  },
  handler: async (ctx, args) => {
    // Take limited conversations to avoid byte limit - most recent 200 should cover active repos
    const conversations = await ctx.db
      .query("conversations")
      .withIndex("by_user_id", (q) => q.eq("user_id", args.user_id))
      .order("desc")
      .take(200);

    const repos = new Set<string>();
    for (const conv of conversations) {
      if (conv.git_remote_url) {
        const repo = extractRepoFromRemoteUrl(conv.git_remote_url);
        if (repo) repos.add(repo);
      }
    }

    return Array.from(repos);
  },
});

// Internal only: this loads the target user's github_access_token and drives
// GitHub as them. No client calls it, and a public shape taking a raw user_id
// would let any caller spend any user's credential.
export const syncRepositoriesForUser = internalAction({
  args: {
    user_id: v.id("users"),
    per_page: v.optional(v.number()),
  },
  returns: v.object({ repos_synced: v.number(), total_commits: v.number(), repos: v.array(v.string()) }),
  handler: async (ctx, args): Promise<{ repos_synced: number; total_commits: number; repos: string[] }> => {
    const user = await ctx.runQuery(internal.commits.getUserById, { user_id: args.user_id });
    const githubToken = githubTokenFor(user, "repo");
    if (!githubToken) {
      throw new Error("User has no GitHub token");
    }

    const activeRepos = await ctx.runQuery(internal.commits.getActiveRepositoriesForUser, {
      user_id: args.user_id,
    });

    if (activeRepos.length === 0) {
      return { repos_synced: 0, total_commits: 0, repos: [] };
    }

    let totalCommits = 0;
    let reposSynced = 0;

    for (const repo of activeRepos) {
      try {
        const result = await ctx.runAction(internal.githubApi.syncRepositoryCommits, {
          repository: repo,
          github_access_token: githubToken,
          per_page: args.per_page ?? 100,
        });
        totalCommits += result.synced;
        reposSynced++;
      } catch (e) {
        console.error(`Failed to sync ${repo}:`, e);
      }
    }

    return { repos_synced: reposSynced, total_commits: totalCommits, repos: activeRepos };
  },
});

export const getUserById = internalQuery({
  args: {
    user_id: v.id("users"),
  },
  handler: async (ctx, args) => {
    return await ctx.db.get(args.user_id);
  },
});

// ── Filling in a commit that arrived without its diff ──
//
// A push webhook carries the message and the file names but no patch, so a
// commit ingested that way has no diff to show. repos.ensureCommitFiles is the
// read-through that fetches it; these two are its halves.

export { commitCarriesDiffs };

export const commitFilesState = internalQuery({
  // The teams whose row this may be, in order: the one whose access is being used, then the one whose checkouts answer.
  args: { repository: v.string(), sha: v.string(), team_ids: v.array(v.id("teams")) },
  handler: async (ctx, args) => {
    let commit: Doc<"commits"> | null = null;
    for (const teamId of args.team_ids) commit ??= await commitRowFor(ctx, { sha: args.sha, repository: args.repository, teamId });
    if (!commit) return null;

    return {
      commit_id: commit._id,
      // A row that names its files but carries none of their diffs (a
      // commit recorded from a session transcript knows the paths, not the
      // patches) still needs the fetch; only a diff counts as having files.
      has_files: commitCarriesDiffs(commit.files),
      needs_repository: !commit.repository,
      from_github: !!commit.from_github,
    };
  },
});

export const applyCommitFiles = internalMutation({
  args: {
    commit_id: v.id("commits"),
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
    author_login: v.optional(v.string()),
    author_avatar_url: v.optional(v.string()),
    // Set when the row reached us from a transcript and never learned which
    // remote it came from. Filling it in here means the next reader finds the
    // commit by {repository, sha} like every other one.
    repository: v.optional(v.string()),
    message: v.optional(v.string()),
    author_name: v.optional(v.string()),
    author_email: v.optional(v.string()),
  },
  // Only GitHub's answer comes through here, so the row's content is GitHub's from now on.
  handler: async (ctx, args) => {
    return await applyCommitFilesTo(ctx, { ...args, from_github: true });
  },
});

/**
 * Write a commit's diff onto its row. Shared by the GitHub fetch above and
 * by a teammate's daemon answering the same need from a checkout
 * (repos.answerLocalRead), so both paths leave an identical row.
 */
export async function applyCommitFilesTo(
  ctx: { db: any },
  args: {
    commit_id: Id<"commits">;
    files: { filename: string; status: string; additions: number; deletions: number; changes: number; patch?: string }[];
    additions: number;
    deletions: number;
    author_login?: string;
    author_avatar_url?: string;
    repository?: string;
    message?: string;
    author_name?: string;
    author_email?: string;
    from_github?: true;
  },
): Promise<{ ok: boolean }> {
  const commit = await ctx.db.get(args.commit_id);
  if (!commit || (commit.from_github && !args.from_github)) return { ok: false };

  // The counts from a push payload are often zero, so the real ones from the
  // commit endpoint replace them. Author identity is only filled in when the
  // row is missing it, since the ingest path may know better.
  const patch: Record<string, any> = {
    // A file the fetch found no diff for (a binary, a pure rename, a mode
    // change) keeps an empty patch rather than none: that is how a fetched
    // row tells itself apart from a push row, which names files and nothing
    // else (commitCarriesDiffs).
    files: args.files.map((f) => ({ ...f, patch: f.patch ?? "" })),
    files_changed: args.files.length,
    insertions: args.additions,
    deletions: args.deletions,
  };
  if (args.from_github) {
    patch.from_github = true;
    if (args.message) patch.message = args.message;
    if (args.author_name) patch.author_name = args.author_name;
    if (args.author_email) patch.author_email = args.author_email;
  }
  if (!commit.repository && args.repository) patch.repository = normalizeRepository(args.repository);
  if (!commit.author_login && args.author_login) patch.author_login = args.author_login;
  if (!commit.author_avatar_url && args.author_avatar_url) {
    patch.author_avatar_url = args.author_avatar_url;
  }
  await ctx.db.patch(args.commit_id, patch);
  return { ok: true };
}
