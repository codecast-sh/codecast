// The server behind `cast pr` and behind the pull request page: every verb
// here takes a CLI token or a signed in session, so both surfaces act through
// the same code.
//
// One resolver decides which pull request a caller meant, and every read and
// write here goes through it. That is the point of the file: the CLI can send
// "123", "owner/repo#123", a URL, a session, or a branch name, and the answer
// is the same object in all five cases.
//
// Everything else this command does already exists. The state folding lives in
// lib/gitRefs, the shepherd binding and its standing trigger live in
// prShepherd, and commenting lives in codeComments. This file resolves, shapes
// for a terminal, and calls those.
//
// Access is team membership, the same rule pull_requests and gitEvents use. A
// session binding is stricter: you may bind only a session you own, so nobody
// can point somebody else's agent at their pull request.

import { ConvexError, v } from "convex/values";
import { action, internalQuery, mutation, query } from "./functions";
import { Doc, Id } from "./_generated/dataModel";
import { api, internal } from "./_generated/api";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import { findConversationByAnyRef } from "./conversationSessionLookup";
import { bindShepherd } from "./prShepherd";
import { submitReviewWithNotes } from "./reviews";
import { withoutOthersPending } from "./codeComments";
import { foldShepherdState, normalizeRepository, prUrl, PASSING_CONCLUSIONS, type CheckEntry } from "./lib/gitRefs";
import { withPrParts } from "./lib/prParts";
import { tokenForPR } from "./lib/prAppAccess";
import { appMergeRefusal, HELD_BY_PROTECTION, heldMessage, mergeStandingFor } from "./lib/mergeStanding";
import { mergeAsked } from "./lib/mergeAsked";
import { parsePrRef, codecastPrUrl } from "@codecast/shared/contracts";
import { pullRequestsLinkedToConversation } from "./lib/prSessions";
import { canAccessConversation, canAccessTask } from "./lib/access";
import { sessionLeftOut } from "./lib/searchSelf";
import { isLinked, shepherdOwner } from "./lib/prWakeAuthor";
import { teamRepositories } from "./lib/teamRepositories";
import { tasksOfPull } from "./lib/changeTasks";
import { githubAccessAdvice, githubAccessGap } from "@codecast/shared/contracts/githubScopes";
import { githubTokenFor } from "./lib/sealedPlaces";

const EVENT_LIMIT = 10;
const LIST_LIMIT = 20;

// Every read and write takes the same locator. `ref` is what the caller typed;
// the rest is what the CLI already knew about the shell it ran in.
const locatorArgs = {
  ref: v.optional(v.string()),
  repository: v.optional(v.string()),
  number: v.optional(v.number()),
  session: v.optional(v.string()),
  branch: v.optional(v.string()),
};

type Locator = {
  ref?: string;
  repository?: string;
  number?: number;
  session?: string;
  branch?: string;
};

type PR = Doc<"pull_requests">;

/**
 * The caller: a signed in web session, or a CLI token. One check serves both
 * surfaces, which is what lets the web page and `cast pr` share every verb
 * below instead of each carrying its own copy.
 */
async function requireCaller(ctx: any, apiToken?: string): Promise<Id<"users">> {
  if (apiToken) {
    const auth = await verifyApiToken(ctx, apiToken);
    if (!auth) throw new Error("Unauthorized");
    return auth.userId as Id<"users">;
  }
  const userId = ctx.auth ? await getAuthUserId(ctx) : null;
  if (!userId) throw new Error("Unauthorized");
  return userId;
}

/** The teams the caller belongs to. A pull request is readable in exactly these. */
async function callerTeams(ctx: any, userId: Id<"users">): Promise<Id<"teams">[]> {
  const memberships = await ctx.db
    .query("team_memberships")
    .withIndex("by_user_id", (q: any) => q.eq("user_id", userId))
    .collect();
  return memberships.map((m: any) => m.team_id);
}

/**
 * The caller's teams' pull requests that `keep` accepts, each team's newest
 * change first, at most `take` per team. Rows stream through the index and
 * only the kept ones are held: collecting every pull request a team ever had
 * ran out of the function's 64 MB heap on a long-lived team (cast pr ls,
 * 2026-11-08).
 *
 * `openOnly` reads open pull requests through by_repository_state, one
 * repository of the team at a time. The team walk cannot stop early for
 * them: a team with fewer open pull requests than `take` streamed every row
 * it ever had, and at ~80 KB a row (files, commits and checks ride on it)
 * `cast pr ls`, whose default is open, passed the 100 MB read limit on a team
 * with 1,351 (2026-12-11).
 */
async function pullRequestsForCaller(
  ctx: any,
  teams: Id<"teams">[],
  keep: (pr: PR) => boolean = () => true,
  take: number = Infinity,
  openOnly?: { repository?: string | null },
): Promise<PR[]> {
  const rows: PR[] = [];
  for (const team of teams) {
    if (openOnly) {
      const repositories = openOnly.repository
        ? [openOnly.repository]
        : await teamRepositories(ctx, "pull_requests", team);
      const open: PR[] = [];
      for (const repository of repositories) {
        for await (const pr of ctx.db
          .query("pull_requests")
          .withIndex("by_repository_state", (q: any) => q.eq("repository", repository).eq("state", "open"))) {
          if (String(pr.team_id) === String(team) && keep(pr)) open.push(pr);
        }
      }
      rows.push(...open.sort(newestFirst).slice(0, take));
      continue;
    }
    let kept = 0;
    for await (const pr of ctx.db
      .query("pull_requests")
      .withIndex("by_team_updated", (q: any) => q.eq("team_id", team))
      .order("desc")) {
      if (!keep(pr)) continue;
      rows.push(pr);
      if (++kept >= take) break;
    }
  }
  return rows;
}

const newestFirst = (a: PR, b: PR) => b.updated_at - a.updated_at;

/** Prefer an open pull request over a closed one, then the most recently changed. */
const openFirst = (a: PR, b: PR) => {
  const rank = (pr: PR) => (pr.state === "open" ? 0 : 1);
  return rank(a) - rank(b) || b.updated_at - a.updated_at;
};

/**
 * Which pull request the caller meant.
 *
 * A number wins outright; one that several repositories share is refused with
 * their names, because the caller may be about to write. Without one, the
 * session's binding answers, and failing that the branch the caller is standing
 * on. Every branch of this filters to the caller's teams before it picks, so an
 * unresolved caller matches nothing rather than everything.
 */
export async function resolvePullRequest(
  ctx: any,
  userId: Id<"users">,
  locator: Locator,
): Promise<PR | null> {
  const parsed = locator.ref ? parsePrRef(locator.ref) : null;
  // A person types the repository, so its case is whatever they typed. Rows are
  // stored under one spelling, and every index below is a byte comparison.
  const repository = normalizeRepository(parsed?.repository ?? locator.repository);
  const number = parsed?.number ?? locator.number;

  const teams = await callerTeams(ctx, userId);
  const teamSet = new Set(teams.map(String));
  const mine = (pr: PR) => teamSet.has(String(pr.team_id));

  if (number != null && repository) {
    const rows = await ctx.db
      .query("pull_requests")
      .withIndex("by_repository_number", (q: any) => q.eq("repository", repository).eq("number", number))
      .collect();
    return rows.filter(mine).sort(newestFirst)[0] ?? null;
  }

  if (number != null) {
    const perTeam: PR[][] = await Promise.all(teams.map((team) =>
      ctx.db
        .query("pull_requests")
        .withIndex("by_team_number", (q: any) => q.eq("team_id", team).eq("number", number))
        .collect()));
    const matches = perTeam.flat().sort(openFirst);
    const names = [...new Set(matches.map((pr) => `${pr.repository}#${pr.number}`))];
    if (names.length > 1) {
      throw new ConvexError({
        code: "INVALID",
        message: `#${number} is a pull request in ${names.length} repositories: ${names.join(", ")}. Pass one of those, or --repo <owner/name>.`,
      });
    }
    return matches[0] ?? null;
  }

  if (locator.session) {
    const conversation = await findConversationByAnyRef(ctx, locator.session, userId);
    if (conversation) {
      const shepherded = await ctx.db
        .query("pull_requests")
        .withIndex("by_shepherd_conversation", (q: any) =>
          q.eq("shepherd_conversation_id", conversation._id))
        .collect();
      const bound = shepherded.filter(mine).sort(openFirst)[0];
      if (bound) return bound;

      const linked = (await pullRequestsLinkedToConversation(ctx, conversation._id)).filter(mine);
      const hit = linked.sort(openFirst)[0];
      if (hit) return hit;
    }
  }

  if (locator.branch && repository) {
    const rows: PR[] = await ctx.db
      .query("pull_requests")
      .withIndex("by_repository", (q: any) => q.eq("repository", repository))
      .collect();
    const onBranch = rows.filter((pr) => mine(pr) && pr.head_ref === locator.branch);
    return onBranch.sort(openFirst)[0] ?? null;
  }

  return null;
}

// ── shaping ──────────────────────────────────────────────────────────────────

/**
 * Green, red and still running, counted from the check runs on the head commit.
 * The verdicts come from foldChecksState's rule, so the table's counts and the
 * folded checks_state can never tell different stories.
 */
export function countChecks(checks: CheckEntry[] | undefined | null): {
  green: number;
  red: number;
  pending: number;
} {
  let green = 0;
  let red = 0;
  let pending = 0;
  for (const check of checks ?? []) {
    if (check.status !== "completed" || !check.conclusion) pending++;
    else if (PASSING_CONCLUSIONS.has(check.conclusion)) green++;
    else red++;
  }
  return { green, red, pending };
}

/**
 * The folded shepherd state, and the one rule for when a pull request has one:
 * a session is bound and still turned on. A released or paused pull request
 * reports nothing, because the state is what a shepherd sees and nobody is
 * watching. The table, `show` and `watch` all read this, so they cannot tell
 * different stories about the same row.
 */
const shepherdState = (pr: PR) =>
  pr.shepherd_conversation_id && pr.shepherd_enabled
    ? (pr.shepherd_state ?? foldShepherdState(pr))
    : null;

/** The session shepherding this pull request, when it has one. */
const shepherdSessionFor = async (ctx: any, pr: PR) =>
  pr.shepherd_conversation_id ? await ctx.db.get(pr.shepherd_conversation_id) : null;

/**
 * The compact row `ls` and `watch` return. `session` is the already loaded
 * shepherd session, so `fullRow` does not read the same document twice.
 */
async function compactRow(ctx: any, row: PR, session?: any) {
  const pr = await withPrParts(ctx, row, ["merge", "checks"]);
  const counts = countChecks(pr.checks);
  const shepherdSession = session !== undefined ? session : await shepherdSessionFor(ctx, pr);
  return {
    id: String(pr._id),
    repository: pr.repository,
    number: pr.number,
    title: pr.title ?? null,
    state: pr.state,
    draft: pr.draft ?? false,
    head_ref: pr.head_ref ?? null,
    base_ref: pr.base_ref ?? null,
    head_sha: pr.head_sha ?? null,
    shepherd_state: shepherdState(pr),
    shepherd_enabled: pr.shepherd_enabled ?? false,
    checks_state: pr.checks_state ?? null,
    checks_green: counts.green,
    checks_red: counts.red,
    checks_pending: counts.pending,
    review_decision: pr.review_decision ?? null,
    unresolved_review_count: pr.unresolved_review_count ?? 0,
    mergeable_state: pr.mergeable_state ?? null,
    session_short_id: shepherdSession?.short_id ?? null,
    updated_at: pr.updated_at,
    url: prUrl(pr.repository, pr.number),
    codecast_url: codecastPrUrl(pr.repository, pr.number),
  };
}

/** Everything `show` prints, in one shape. The shepherd session's title only to a caller who may read it. */
async function fullRow(ctx: any, userId: Id<"users">, row: PR) {
  const pr = await withPrParts(ctx, row, ["merge", "checks"]);
  const shepherdSession = await shepherdSessionFor(ctx, pr);
  const compact = await compactRow(ctx, pr, shepherdSession);
  const trigger = pr.shepherd_task_id ? await ctx.db.get(pr.shepherd_task_id) : null;

  return {
    ...compact,
    base_sha: pr.base_sha ?? null,
    author_github_username: pr.author_github_username ?? null,
    behind_by: pr.behind_by ?? null,
    mergeable: pr.mergeable ?? null,
    auto_merge: pr.auto_merge ?? null,
    checks: pr.checks ?? [],
    requested_reviewers: pr.requested_reviewers ?? [],
    additions: pr.additions ?? null,
    deletions: pr.deletions ?? null,
    changed_files: pr.changed_files ?? null,
    shepherd: {
      session_id: pr.shepherd_conversation_id ? String(pr.shepherd_conversation_id) : null,
      session_short_id: shepherdSession?.short_id ?? null,
      session_title: shepherdSession && (await canAccessConversation(ctx, userId, shepherdSession)) ? shepherdSession.title ?? null : null,
      enabled: pr.shepherd_enabled ?? false,
      // What wakes it. An older server sends nothing here, which is how the CLI knows it was not heard.
      wakes: pr.shepherd_wakes ?? "work",
      state: compact.shepherd_state,
      state_at: pr.shepherd_state_at ?? null,
      last_wake_at: pr.shepherd_last_wake_at ?? null,
      last_wake_reason: pr.shepherd_last_wake_reason ?? null,
      wake_count: pr.shepherd_wake_count ?? 0,
      trigger_short_id: trigger?.short_id ?? null,
      // Paused from its own page: nothing wakes it until it is resumed. An older server sends none.
      trigger_status: trigger?.status ?? null,
      // Only teammates with a linked GitHub account wake it until its owner links one (lib/prWakeAuthor).
      owner_unlinked: !!shepherdSession && !isLinked(await shepherdOwner(ctx, pr)),
    },
  };
}

async function eventsFor(ctx: any, pr: PR, limit: number) {
  const rows = await ctx.db
    .query("external_events")
    .withIndex("by_pr_created", (q: any) => q.eq("pr_id", pr._id))
    .order("desc")
    .take(limit);
  return rows.map((event: any) => ({
    id: String(event._id),
    kind: event.kind,
    title: event.title,
    summary: event.summary ?? null,
    actor_login: event.actor_login ?? null,
    url: event.url ?? null,
    sha: event.sha ?? null,
    created_at: event.created_at,
  }));
}

// ── reads ────────────────────────────────────────────────────────────────────

export const ls = query({
  args: {
    api_token: v.optional(v.string()),
    repository: v.optional(v.string()),
    state: v.optional(v.string()),
    mine: v.optional(v.boolean()),
    shepherded: v.optional(v.boolean()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const user = await ctx.db.get(userId);
    const limit = args.limit ?? LIST_LIMIT;
    const repository = args.repository ? normalizeRepository(args.repository) : null;
    const wanted = await pullRequestsForCaller(ctx, await callerTeams(ctx, userId), (pr) => {
      if (repository && pr.repository !== repository) return false;
      if (args.state && pr.state !== args.state) return false;
      if (args.mine && pr.author_github_username !== user?.github_username) return false;
      if (args.shepherded && !pr.shepherd_conversation_id) return false;
      return true;
    }, limit, args.state === "open" ? { repository } : undefined);

    wanted.sort(newestFirst);
    const page = wanted.slice(0, limit);
    return {
      pull_requests: await Promise.all(page.map((pr) => compactRow(ctx, pr))),
    };
  },
});

export const resolve = query({
  args: { api_token: v.optional(v.string()), ...locatorArgs },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const pr = await resolvePullRequest(ctx, userId, args);
    return { pull_request: pr ? await compactRow(ctx, pr) : null };
  },
});

export const show = query({
  // agent_read and no_memory: the gate's (lib/noMemory.ts), which sessions the answer leaves out (sessionLeftOut).
  args: { api_token: v.optional(v.string()), ...locatorArgs, agent_read: v.optional(v.boolean()), no_memory: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const pr = await resolvePullRequest(ctx, userId, args);
    if (!pr) return { pull_request: null };

    const comments = withoutOthersPending(await ctx.db
      .query("review_comments")
      .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pr._id))
      .collect(), userId);
    const open = comments
      .filter((comment: any) => !comment.resolved && !comment.pending_review)
      .sort((a: any, b: any) => a.created_at - b.created_at)
      .slice(0, 20);
    const unresolved = [];
    for (const comment of open) {
      // A comment an agent wrote through the CLI carries no GitHub username,
      // only the session that wrote it. Name that session, the way codecast
      // names an agent everywhere else, instead of leaving the author blank.
      let author = comment.author_github_username ?? null;
      if (!author && comment.conversation_id) {
        const conversation = await ctx.db.get(comment.conversation_id);
        author = conversation?.short_id ?? null;
      }
      unresolved.push({
        id: String(comment._id),
        author,
        file_path: comment.file_path ?? null,
        line_number: comment.line_number ?? null,
        content: comment.content,
        url: comment.html_url ?? null,
      });
    }

    const sessions = [];
    const leftOut = sessionLeftOut(args);
    const seen = new Set<string>();
    const sessionIds = [
      ...(pr.shepherd_conversation_id ? [pr.shepherd_conversation_id] : []),
      ...(pr.linked_session_ids ?? []),
    ];
    for (const id of sessionIds) {
      if (seen.has(String(id))) continue;
      seen.add(String(id));
      const conversation = await ctx.db.get(id);
      // Reading the pull request is team membership; a linked session keeps its
      // own rule, so a private one never shows its title here.
      if (!conversation || leftOut?.(conversation) || !(await canAccessConversation(ctx, userId, conversation))) continue;
      sessions.push({
        id: String(conversation._id),
        short_id: conversation.short_id ?? null,
        title: conversation.title ?? null,
        shepherd: String(id) === String(pr.shepherd_conversation_id),
      });
    }

    const tasks = [];
    for (const id of await tasksOfPull(ctx, pr)) {
      const task = await ctx.db.get(id);
      // Reading the pull request is team membership; a linked task keeps its own rule.
      if (!task || !(await canAccessTask(ctx, userId, task))) continue;
      tasks.push({ id: String(task._id), short_id: task.short_id, title: task.title, status: task.status });
    }

    return {
      pull_request: await fullRow(ctx, userId, pr),
      unresolved_comments: unresolved,
      sessions,
      tasks,
      events: await eventsFor(ctx, pr, EVENT_LIMIT),
    };
  },
});

export const events = query({
  args: { api_token: v.optional(v.string()), ...locatorArgs, limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const pr = await resolvePullRequest(ctx, userId, args);
    if (!pr) return { pull_request: null, events: [] };
    return {
      pull_request: await compactRow(ctx, pr),
      events: await eventsFor(ctx, pr, args.limit ?? 30),
    };
  },
});

/**
 * The reactive query behind `cast pr watch`. It answers with the compact rows
 * only, because the CLI diffs whole frames: a query that returned the timeline
 * too would re-push the entire history on every check run.
 */
export const watchPRs = query({
  args: {
    api_token: v.optional(v.string()),
    repository: v.optional(v.string()),
    pr_ids: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const wantedIds = args.pr_ids ? new Set(args.pr_ids) : null;
    const watched = await pullRequestsForCaller(ctx, await callerTeams(ctx, userId), (pr) => {
      if (wantedIds) return wantedIds.has(String(pr._id));
      if (args.repository && pr.repository !== normalizeRepository(args.repository)) return false;
      // Without an explicit set, a closed pull request has nothing left to
      // report, and leaving it in makes every watcher carry dead rows forever.
      return pr.state === "open";
    }, Infinity, wantedIds ? undefined : {
      repository: args.repository ? normalizeRepository(args.repository) : null,
    });
    watched.sort(newestFirst);

    return { pull_requests: await Promise.all(watched.map((pr) => compactRow(ctx, pr))) };
  },
});

// ── the shepherd binding ─────────────────────────────────────────────────────

const shepherdArgs = {
  api_token: v.optional(v.string()),
  ...locatorArgs,
  action: v.union(v.literal("on"), v.literal("off"), v.literal("status")),
  // The session to bind. A caller may point only their own agent at a pull
  // request, never somebody else's.
  bind_session: v.optional(v.string()),
  // What wakes it: only what needs work, or everything. Left out keeps what is set.
  wakes: v.optional(v.union(v.literal("work"), v.literal("everything"))),
};

export const shepherd = mutation({
  args: shepherdArgs,
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const pr = await resolvePullRequest(ctx, userId, args);
    if (!pr) return { pull_request: null };

    if (args.action === "status") {
      return { pull_request: await fullRow(ctx, userId, pr), changed: false };
    }

    let conversationId: Id<"conversations"> | undefined;
    if (args.action === "on") {
      if (!args.bind_session) throw new Error("Naming a session is required to start shepherding");
      const conversation = await findConversationByAnyRef(ctx, args.bind_session, userId);
      if (!conversation) throw new Error(`No session of yours matches "${args.bind_session}"`);
      conversationId = conversation._id as Id<"conversations">;
    }

    // prShepherd owns the binding: it arms or retires the standing trigger and
    // refreshes the session card in the same write.
    await bindShepherd(ctx, pr, conversationId, args.action === "on", args.wakes);

    return { pull_request: await fullRow(ctx, userId, (await ctx.db.get(pr._id)) as PR), changed: true };
  },
});

// A pull request opened a moment ago has no row until its webhook lands, so
// `on` reads that one from GitHub and tries once more.
export const shepherdOn = action({
  args: shepherdArgs,
  handler: async (ctx, args): Promise<{ pull_request: Awaited<ReturnType<typeof fullRow>> | null; changed?: boolean }> => {
    const result = await ctx.runMutation(api.prCli.shepherd, args);
    const { api_token, repository, number } = args;
    if (result.pull_request || args.action !== "on" || !repository || number == null) return result;
    const fetched = await ctx.runAction(api.githubApp.fetchPull, { api_token, repository, number }).catch((error: unknown) => {
      console.error(`Reading ${repository}#${number} for its shepherd failed:`, error);
      return { ok: false };
    });
    return fetched.ok ? ctx.runMutation(api.prCli.shepherd, args) : result;
  },
});

// ── review threads ───────────────────────────────────────────────────────────
//
// Resolving is codeComments' job, the same as commenting. What this adds is
// naming the thread: a caller reads `cast pr threads`, then says "that one"
// with a short id or the file and line it sits on.

/** The short form of a comment id: its last 8 characters, as triggers do. */
const shortCommentId = (id: string) => String(id).slice(-8);

async function commentRows(ctx: any, pr: PR, userId: Id<"users">): Promise<any[]> {
  const rows = await ctx.db
    .query("review_comments")
    .withIndex("by_pull_request", (q: any) => q.eq("pull_request_id", pr._id))
    .collect();
  return withoutOthersPending(rows, userId).sort((a: any, b: any) => a.created_at - b.created_at);
}

/** Who wrote a comment: the GitHub login, or the session an agent wrote it from. */
async function commentAuthor(ctx: any, comment: any): Promise<string | null> {
  if (comment.author_github_username) return comment.author_github_username;
  if (comment.conversation_id) {
    const conversation = await ctx.db.get(comment.conversation_id);
    return conversation?.short_id ?? null;
  }
  return null;
}

async function threadRow(ctx: any, comment: any) {
  return {
    id: String(comment._id),
    short_id: shortCommentId(comment._id),
    file_path: comment.file_path ?? null,
    line_number: comment.line_number ?? null,
    line_end: comment.line_end ?? null,
    side: comment.side ?? null,
    // The commented text, so a reader in a checkout can find where it is now.
    anchor_lines: comment.anchor_lines ?? null,
    author: await commentAuthor(ctx, comment),
    resolved: !!comment.resolved,
    // One line is all a list needs; `cast pr show` carries the whole comment.
    first_line: String(comment.content ?? "").split("\n")[0],
    url: comment.html_url ?? null,
    created_at: comment.created_at,
  };
}

export const threads = query({
  args: { api_token: v.optional(v.string()), ...locatorArgs, all: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const pr = await resolvePullRequest(ctx, userId, args);
    if (!pr) return { pull_request: null, threads: [] };

    const rows = await commentRows(ctx, pr, userId);
    const wanted = args.all ? rows : rows.filter((c: any) => !c.resolved);
    return {
      pull_request: await compactRow(ctx, pr),
      threads: await Promise.all(wanted.map((c: any) => threadRow(ctx, c))),
      resolved_count: rows.filter((c: any) => c.resolved).length,
      total: rows.length,
    };
  },
});

/** A convex id is 32 characters of lowercase and digits; nothing else is. */
const looksLikeId = (text: string) => /^[a-z0-9]{32}$/.test(text);
const looksLikeShortId = (text: string) => /^[a-z0-9]{8}$/.test(text);

/** "src/auth.ts:12" and "src/auth.ts" both name a place in the diff. */
export function parseCommentLocation(selector: string): { file: string; line?: number } | null {
  const text = selector.trim();
  if (!text || looksLikeId(text)) return null;
  const withLine = text.match(/^(.+):(\d+)$/);
  if (withLine) return { file: withLine[1], line: Number(withLine[2]) };
  // A bare word with no slash or dot is more likely a mistyped id than a path.
  if (!text.includes("/") && !text.includes(".")) return null;
  return { file: text };
}

/**
 * The comment a caller named, by its id, the last 8 characters of it, or a file
 * and line. Those can cover several, so an unresolved thread wins over a
 * settled one, and a genuine tie comes back for the caller to break.
 */
export const findComment = query({
  args: { api_token: v.optional(v.string()), ...locatorArgs, selector: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const pr = await resolvePullRequest(ctx, userId, args);
    if (!pr) return { pull_request: null, comment_id: null, matches: [] };

    const rows = await commentRows(ctx, pr, userId);
    const selector = args.selector.trim();
    const shaped = async (list: any[]) => await Promise.all(list.map((c: any) => threadRow(ctx, c)));

    const byId = rows.filter(
      (c: any) =>
        (looksLikeId(selector) && String(c._id) === selector) ||
        (looksLikeShortId(selector) && shortCommentId(c._id) === selector),
    );
    if (byId.length) {
      const matches = await shaped(byId);
      if (byId.length === 1) return { pull_request: await compactRow(ctx, pr), comment_id: matches[0].id, matches };
      // Two threads whose ids end alike: only the whole id names one.
      return { pull_request: await compactRow(ctx, pr), comment_id: null, matches: matches.map((m) => ({ ...m, short_id: m.id })) };
    }

    const location = parseCommentLocation(selector);
    if (!location) {
      return { pull_request: await compactRow(ctx, pr), comment_id: null, matches: [] };
    }

    const atLocation = rows.filter(
      (c: any) =>
        c.file_path === location.file &&
        (location.line === undefined || c.line_number === location.line),
    );
    // An unresolved thread is what somebody means by "resolve src/auth.ts:12";
    // a settled one is only reachable when nothing there is still open.
    const open = atLocation.filter((c: any) => !c.resolved);
    const candidates = open.length ? open : atLocation;
    return {
      pull_request: await compactRow(ctx, pr),
      comment_id: candidates.length === 1 ? String(candidates[0]._id) : null,
      matches: await shaped(candidates),
    };
  },
});

// ── acting on GitHub ─────────────────────────────────────────────────────────
//
// Reviewing, merging and closing all leave a mark on GitHub under somebody's
// name, so the identity the call carries is the whole question here.
//
// A review is a person's judgement. It goes out under the caller's own GitHub
// token or it does not go out at all: posting it as the app would put the
// codecast bot's name on an opinion a person formed, which is a different
// claim than the one they made. A merge or a close is an operation rather
// than an opinion, so those fall back to the installation token when the
// caller has not connected GitHub, and say whose name they went out under.
//
// Nothing here writes the result into our own tables. GitHub sends the merge,
// the close and the review back as webhooks, and githubWebhooks already
// records each one and stands the shepherd down. A second writer here would
// race that one and duplicate the row.

/** The caller, the pull request they named, and the token to act with. */
export const actorFor = internalQuery({
  args: { api_token: v.optional(v.string()), ...locatorArgs },
  handler: async (ctx, args) => {
    const userId = await requireCaller(ctx, args.api_token);
    const pr = await resolvePullRequest(ctx, userId, args);
    if (!pr) return null;
    const user = await ctx.db.get(userId);
    return {
      user_id: String(userId),
      github_token: githubTokenFor(user as any, "repo"),
      github_gap: githubAccessGap(user as any, "repo"),
      github_username: (user as any)?.github_username ?? null,
      pr: {
        id: String(pr._id),
        repository: pr.repository,
        number: pr.number,
        title: pr.title ?? null,
        state: pr.state,
        head_ref: pr.head_ref ?? null,
        url: prUrl(pr.repository, pr.number),
      },
    };
  },
});

const NO_MATCH = "No pull request matched that reference";

/**
 * GitHub's own words, with the action boundary's wrapping taken off.
 *
 * An error thrown inside an action reaches its caller as text carrying
 * "Uncaught Error:" and a stack frame from the far side, and some deployments
 * prefix a [CONVEX ...] tag as well. None of that belongs in front of somebody
 * who typed `cast pr review`; "Can not approve your own pull request" does.
 */
export function githubSentence(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  // Everything before the first stack frame is the message.
  let text = raw.split(/\n\s+at\s/)[0];
  text = text.replace(/^\[CONVEX[^\]]*\]\s*/, "");
  text = text.replace(/^\[Request ID:[^\]]*\]\s*/, "");
  text = text.replace(/^Server Error\s*/, "");
  // The last "Uncaught Error:" wins: nesting adds them at the front.
  const marker = text.lastIndexOf("Uncaught Error:");
  if (marker !== -1) text = text.slice(marker + "Uncaught Error:".length);
  return text.trim() || raw.trim();
}

const failureText = githubSentence;

export const review = action({
  args: {
    api_token: v.optional(v.string()),
    ...locatorArgs,
    event: v.union(v.literal("APPROVE"), v.literal("REQUEST_CHANGES"), v.literal("COMMENT")),
    body: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<any> => {
    const actor: any = await ctx.runQuery(internal.prCli.actorFor, {
      api_token: args.api_token,
      ref: args.ref,
      repository: args.repository,
      number: args.number,
      session: args.session,
      branch: args.branch,
    });
    if (!actor) return { error: NO_MATCH };

    // The same submission the page makes: the verdict, the summary, and every
    // note the caller holds pending on this pull request, as one review.
    return await submitReviewWithNotes(ctx, actor.user_id, actor.pr.id, args.event, args.body);
  },
});

/** The caller's own token, or the app's, for an operation either may perform. */
async function operationToken(
  ctx: any,
  actor: any,
): Promise<{ token: string; as: string } | null> {
  if (actor.github_token) return { token: actor.github_token, as: actor.github_username ?? "you" };
  const installation: string | null = await tokenForPR(ctx, actor.pr.id);
  return installation ? { token: installation, as: "the codecast app" } : null;
}

/** Why nothing can act: the person's own gap says what to do, and the app's installation is the other way. */
const noTokenRefusal = (actor: any) => {
  const gap = actor.github_gap ?? "link";
  return {
    error: `No GitHub token to act with, and the repository has no codecast installation. ${githubAccessAdvice(gap, "repo")}.`,
    github_gap: gap,
  };
};

// What a merge-like verb may carry: the head the person looked at. GitHub
// refuses when the branch has moved since, so a push that lands while they
// read is never merged, queued or updated unseen.
const headGuard = { expected_head_sha: v.optional(v.string()) };
const mergeMethod = v.optional(v.union(v.literal("merge"), v.literal("squash"), v.literal("rebase")));

/** A press of Merge in the app by the person: neither the CLI's nor one made in a tab an agent drives. */
const pressedByPerson = (args: { api_token?: string; agent_tab?: boolean }): boolean => !args.api_token && !args.agent_tab;

/**
 * Merge on GitHub. A merge that branch protection holds goes through only when
 * the caller asked to bypass (`bypass`, what `--admin` sends) and GitHub says
 * their identity may; without the ask it is refused here, so an admin's token
 * never skips a team's required checks by accident, from the page or from an
 * agent running `cast pr merge`. Whoever asks, its change must be one that may land now (lib/mergeAsked.ts).
 */
export const merge = action({
  args: {
    api_token: v.optional(v.string()),
    ...locatorArgs,
    ...headGuard,
    method: mergeMethod,
    delete_branch: v.optional(v.boolean()),
    bypass: v.optional(v.boolean()),
    agent_tab: v.optional(v.boolean()), // the recorded route (lib/answerRoute.ts)
    // Merge as codecast's GitHub app, only once codecast's own approval rule holds (changeApprovals.mergeAsApp).
    as_app: v.optional(v.boolean()),
    commit_title: v.optional(v.string()),
    commit_message: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<any> => args.as_app ? mergeAsApp(ctx, args) :
    pullRequestVerb(ctx, args, { requireState: "open" }, async (actor, acting) => {
      const at = { repository: actor.pr.repository, pr_number: actor.pr.number };
      const access = await mergeStandingFor(ctx, actor.pr, acting.token, !actor.github_token);
      const held = HELD_BY_PROTECTION.has(access.merge_state);
      if (held && !(args.bypass && access.can_bypass)) {
        throw new Error(heldMessage(actor.pr, access.merge_state, access.can_bypass, acting.as));
      }
      const refused = actor.github_token ? null : appMergeRefusal(actor.pr, access.merge_state);
      if (refused) throw new Error(refused);
      // What was asked about is what merges: GitHub refuses once the branch has moved on.
      const head_sha = args.expected_head_sha ?? access.head_sha;
      if (!head_sha) throw new Error(`GitHub did not say which commit ${actor.pr.repository}#${actor.pr.number} stands at: try again in a moment.`);
      const result: any = await mergeAsked(ctx, { ...at, head_sha, pressed: pressedByPerson(args) }, () => ctx.runAction(internal.githubApi.mergePullRequest, {
        ...at,
        method: args.method ?? "squash",
        github_access_token: acting.token,
        delete_branch: args.delete_branch,
        head_ref: actor.pr.head_ref ?? undefined,
        expected_head_sha: head_sha,
        bypass_node_id: held ? access.id : undefined,
        ...(args.commit_title !== undefined ? { commit_title: args.commit_title } : {}),
        ...(args.commit_message !== undefined ? { commit_message: args.commit_message } : {}),
      }));
      if (result.error) throw new Error(result.error);
      return {
        merged: result.merged,
        sha: result.sha,
        branch_deleted: result.branch_deleted,
        head_ref: actor.pr.head_ref,
        bypassed: held,
      };
    }),
});

/**
 * `cast pr merge --as-app`: the caller (signed in, in the pull request's team) asks codecast's app to merge. The app's
 * installation token is the only credential, never the caller's, and never a bypass; the merge goes ahead only when
 * codecast's approval rule holds on the head the caller named (changeApprovals.mergeAsApp).
 */
async function mergeAsApp(ctx: any, args: Locator & { api_token?: string; expected_head_sha?: string; method?: "merge" | "squash" | "rebase"; delete_branch?: boolean; bypass?: boolean; commit_title?: string; commit_message?: string }): Promise<any> {
  if (args.bypass) return { error: "A merge as codecast's app never bypasses branch protection: drop --admin." };
  if (!args.expected_head_sha) return { error: "A merge as codecast's app merges only the head you looked at: pass --head <sha>." };
  const actor: any = await ctx.runQuery(internal.prCli.actorFor, {
    api_token: args.api_token, ref: args.ref, repository: args.repository, number: args.number, session: args.session, branch: args.branch,
  });
  if (!actor) return { error: NO_MATCH };
  if (actor.pr.state !== "open") return { error: `${actor.pr.repository}#${actor.pr.number} is ${actor.pr.state}, not open.` };
  const where = { repository: actor.pr.repository, number: actor.pr.number, as: "the codecast app" };
  try {
    const result: any = await ctx.runAction(internal.changeApprovals.mergeAsApp, {
      repository: actor.pr.repository,
      pr_number: actor.pr.number,
      expected_head_sha: args.expected_head_sha,
      method: args.method,
      delete_branch: args.delete_branch,
      head_ref: actor.pr.head_ref ?? undefined,
      ...(args.commit_title !== undefined ? { commit_title: args.commit_title } : {}),
      ...(args.commit_message !== undefined ? { commit_message: args.commit_message } : {}),
    });
    if (result.error) return { ...where, error: result.error };
    return { ...where, merged: result.merged, sha: result.sha, branch_deleted: result.branch_deleted, head_ref: actor.pr.head_ref, bypassed: false };
  } catch (error) {
    return { ...where, error: failureText(error) };
  }
}

/**
 * Whether this caller could merge the pull request now, as GitHub answers for
 * the identity a merge would act as: its live merge state and whether that
 * identity may bypass branch protection. The page asks before offering a
 * bypass, so the option appears only for people who hold the right.
 */
export const mergeAccess = action({
  args: { api_token: v.optional(v.string()), ...locatorArgs },
  handler: async (ctx, args): Promise<any> =>
    pullRequestVerb(ctx, args, { requireState: "open" }, async (actor, acting) => {
      const access = await mergeStandingFor(ctx, actor.pr, acting.token, !actor.github_token);
      return {
        merge_state: access.merge_state,
        held: HELD_BY_PROTECTION.has(access.merge_state),
        can_bypass: access.can_bypass,
        head_sha: access.head_sha,
      };
    }),
});

/** GitHub's auto-merge: on (merge by `method` once checks and reviews pass) or off. */
export const autoMerge = action({
  args: { api_token: v.optional(v.string()), ...locatorArgs, ...headGuard, enabled: v.boolean(), method: mergeMethod, agent_tab: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<any> =>
    pullRequestVerb(ctx, args, { requireState: "open" }, async (actor, acting) => {
      const at = { repository: actor.pr.repository, pr_number: actor.pr.number };
      const refused: string | null = args.enabled ? await ctx.runQuery(internal.changeMerges.mayMerge, { ...at, head_sha: args.expected_head_sha, pressed: pressedByPerson(args) }) : null;
      if (refused) throw new Error(`auto-merge stays off: ${refused}`);
      const result: any = await ctx.runAction(internal.githubApi.setAutoMerge, {
        ...at,
        enabled: args.enabled,
        method: args.method,
        expected_head_sha: args.enabled ? args.expected_head_sha : undefined,
        github_access_token: acting.token,
      });
      return { auto_merge: result.auto_merge, method: args.enabled ? args.method ?? "squash" : undefined };
    }),
});

/** Merge the base branch into the pull request's branch. */
export const updateBranch = action({
  args: { api_token: v.optional(v.string()), ...locatorArgs, ...headGuard },
  handler: async (ctx, args): Promise<any> =>
    pullRequestVerb(ctx, args, { requireState: "open" }, async (actor, acting) => {
      const result: any = await ctx.runAction(internal.githubApi.updatePullRequestBranch, {
        repository: actor.pr.repository,
        pr_number: actor.pr.number,
        expected_head_sha: args.expected_head_sha,
        github_access_token: acting.token,
      });
      return { updated: true, message: result.message };
    }),
});

/**
 * The shared shape of a verb that changes a pull request on GitHub: resolve
 * the caller and the pull request, pick a token, run one GitHub call, and
 * answer with GitHub's words when it refuses. Nothing here writes our own
 * tables: the webhook that follows is the one writer.
 */
async function pullRequestVerb(
  ctx: any,
  args: Locator & { api_token?: string },
  options: { requireState?: "open" | "closed" },
  run: (actor: any, acting: { token: string; as: string }) => Promise<Record<string, unknown>>,
): Promise<any> {
  const actor: any = await ctx.runQuery(internal.prCli.actorFor, {
    api_token: args.api_token,
    ref: args.ref,
    repository: args.repository,
    number: args.number,
    session: args.session,
    branch: args.branch,
  });
  if (!actor) return { error: NO_MATCH };
  if (options.requireState && actor.pr.state !== options.requireState) {
    return { error: `${actor.pr.repository}#${actor.pr.number} is ${actor.pr.state}, not ${options.requireState}.` };
  }
  const acting = await operationToken(ctx, actor);
  if (!acting) return noTokenRefusal(actor);
  try {
    const result = await run(actor, acting);
    return { repository: actor.pr.repository, number: actor.pr.number, as: acting.as, ...result };
  } catch (error) {
    return { error: failureText(error) };
  }
}

export const reopen = action({
  args: { api_token: v.optional(v.string()), ...locatorArgs },
  handler: async (ctx, args): Promise<any> =>
    pullRequestVerb(ctx, args, { requireState: "closed" }, async (actor, acting) => {
      const result: any = await ctx.runAction(internal.githubApi.reopenPullRequest, {
        repository: actor.pr.repository,
        pr_number: actor.pr.number,
        github_access_token: acting.token,
      });
      return { state: result.state };
    }),
});

export const draft = action({
  args: { api_token: v.optional(v.string()), ...locatorArgs, draft: v.boolean() },
  handler: async (ctx, args): Promise<any> =>
    pullRequestVerb(ctx, args, { requireState: "open" }, async (actor, acting) => {
      const result: any = await ctx.runAction(internal.githubApi.setPullRequestDraft, {
        repository: actor.pr.repository,
        pr_number: actor.pr.number,
        draft: args.draft,
        github_access_token: acting.token,
      });
      return { draft: result.draft };
    }),
});

export const reviewers = action({
  args: {
    api_token: v.optional(v.string()),
    ...locatorArgs,
    add: v.optional(v.array(v.string())),
    remove: v.optional(v.array(v.string())),
  },
  handler: async (ctx, args): Promise<any> =>
    pullRequestVerb(ctx, args, { requireState: "open" }, async (actor, acting) => {
      const result: any = await ctx.runAction(internal.githubApi.setRequestedReviewers, {
        repository: actor.pr.repository,
        pr_number: actor.pr.number,
        add: args.add,
        remove: args.remove,
        github_access_token: acting.token,
      });
      return { requested_reviewers: result.requested_reviewers };
    }),
});

export const edit = action({
  args: { api_token: v.optional(v.string()), ...locatorArgs, title: v.optional(v.string()), body: v.optional(v.string()) },
  handler: async (ctx, args): Promise<any> =>
    pullRequestVerb(ctx, args, {}, async (actor, acting) => {
      const result: any = await ctx.runAction(internal.githubApi.updatePullRequest, {
        repository: actor.pr.repository,
        pr_number: actor.pr.number,
        title: args.title,
        body: args.body,
        github_access_token: acting.token,
      });
      return { title: result.title, body: result.body };
    }),
});

export const close = action({
  args: { api_token: v.optional(v.string()), ...locatorArgs },
  handler: async (ctx, args): Promise<any> => {
    const actor: any = await ctx.runQuery(internal.prCli.actorFor, {
      api_token: args.api_token,
      ref: args.ref,
      repository: args.repository,
      number: args.number,
      session: args.session,
      branch: args.branch,
    });
    if (!actor) return { error: NO_MATCH };
    if (actor.pr.state !== "open") {
      return { error: `${actor.pr.repository}#${actor.pr.number} is already ${actor.pr.state}.` };
    }

    const acting = await operationToken(ctx, actor);
    if (!acting) return noTokenRefusal(actor);

    try {
      await ctx.runAction(internal.githubApi.closePullRequest, {
        repository: actor.pr.repository,
        pr_number: actor.pr.number,
        github_access_token: acting.token,
      });
      return { repository: actor.pr.repository, number: actor.pr.number, state: "closed", as: acting.as };
    } catch (error) {
      return { error: failureText(error) };
    }
  },
});
