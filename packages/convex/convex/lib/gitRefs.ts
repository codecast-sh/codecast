// Git references, folded.
//
// Two jobs live here, both pure enough to unit test:
//   1. Reading codecast object ids out of free git text — a commit message, a
//      PR title or body, a branch name — and resolving them to rows.
//   2. Folding many small GitHub facts (check runs, a review decision, a
//      merge state) into the one word a card can show.
//
// Everything a webhook processor or the PR shepherd needs to answer "what does
// this git activity mean" is here, so the processors stay thin.

import { Doc, Id } from "../_generated/dataModel";
import { inferEntityTypeFromShortId, shortIdSource } from "@codecast/shared/entities";
import { extractSessionTrailer } from "@codecast/shared/blame";
import { isConversationOwner, isConversationTeamVisible } from "../privacy";
import { normalizeRepository } from "@codecast/shared/contracts";
// accessKeys, not ./access: access.ts pulls in function modules, and this file
// loads inside webhook modules (an import cycle there breaks module init).
import { accessStampFor, authorizedFor, heldKeysFor, resolveWorkspaceKey } from "./accessKeys";

type Db = { db: any };

const GIT_SHORT_ID_RE = new RegExp(`\\b(?:${shortIdSource()})\\b`, "gi");

/**
 * Every task short id in a piece of git text, lowercased and deduped, in the
 * order it appears.
 *
 * The scan comes from the shared short id registry, so a newly registered
 * prefix needs no change here. Its boundary is `\b`, not prose's: a branch
 * joins words with hyphens (`ct-123-fix-auth`, `wip/ct-4102-and-ct-88`), so a
 * hyphen beside an id separates it here, where in prose it would make the id
 * part of a word. Only task ids survive the filter: a PR body that mentions
 * pl-88 links its plan through the task, not directly.
 */
export function extractTaskShortIds(text: string | null | undefined): string[] {
  if (!text) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const match of text.match(GIT_SHORT_ID_RE) ?? []) {
    const id = match.toLowerCase();
    if (inferEntityTypeFromShortId(id) !== "task") continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** Who is linking: the codecast user behind the git activity, and the team it routes to. */
export type LinkScope = { userId?: Id<"users"> | null; teamId?: Id<"teams"> | null };

export type TaskLinks = {
  task_ids: Id<"tasks">[];
  plan_ids: Id<"plans">[];
  project_ids: Id<"projects">[];
};

/**
 * Whether git activity may link a task. Short ids are sequential and anyone
 * can write any id into a commit or a PR, so a link is decided by access: the
 * user behind the activity can read the task, or the task lives in the
 * workspace of the team the repository routes to.
 */
export async function isTaskLinkable(ctx: Db, task: Doc<"tasks">, scope: LinkScope): Promise<boolean> {
  // canAccessTask's rule: the task's stamp against the keys the user holds.
  if (scope.userId && authorizedFor(await accessStampFor(ctx, "tasks", task), String(scope.userId), await heldKeysFor(ctx, scope.userId))) return true;
  return !!scope.teamId && (await resolveWorkspaceKey(ctx, task)) === `team:${String(scope.teamId)}`;
}

/**
 * Short ids to real rows that `scope` may link, plus the plans and projects
 * those tasks belong to.
 *
 * A miss is silent: git text names ids from other workspaces and from before
 * the task was deleted, and a push must never fail because a commit message
 * quoted a stale id. A task outside the scope is a miss.
 */
export async function resolveTaskLinks(ctx: Db, shortIds: string[], scope: LinkScope): Promise<TaskLinks> {
  const task_ids: Id<"tasks">[] = [];
  const planIds = new Set<string>();
  const projectIds = new Set<string>();

  for (const shortId of shortIds) {
    const task = await ctx.db
      .query("tasks")
      .withIndex("by_short_id", (q: any) => q.eq("short_id", shortId))
      .first();
    if (!task || !(await isTaskLinkable(ctx, task, scope))) continue;
    task_ids.push(task._id);
    if (task.plan_id) planIds.add(String(task.plan_id));
    if (task.project_id) projectIds.add(String(task.project_id));
  }

  return {
    task_ids,
    plan_ids: [...planIds] as Id<"plans">[],
    project_ids: [...projectIds] as Id<"projects">[],
  };
}

/** Read the task links `scope` may make straight out of git text. */
export async function resolveTaskLinksFromText(ctx: Db, scope: LinkScope, ...texts: (string | null | undefined)[]): Promise<TaskLinks> {
  return resolveTaskLinks(ctx, extractTaskShortIds(texts.filter(Boolean).join("\n")), scope);
}

// ── Which sessions git activity may link ──

/**
 * Whether git activity may link a session. A linked session reaches the pull
 * request, the repo page, search, and the comment codecast posts on GitHub,
 * so the link is decided by access, never by routing or a branch name: the
 * user behind the activity owns the session, or it is routed to the team AND
 * team-visible under the conversation visibility rule.
 */
export async function isConversationLinkable(ctx: Db, conv: Doc<"conversations">, scope: LinkScope): Promise<boolean> {
  if (scope.userId && (await isConversationOwner(ctx, scope.userId, conv))) return true;
  return !!scope.teamId && String(conv.team_id) === String(scope.teamId) && (await isConversationTeamVisible(ctx, conv));
}

/**
 * The sessions on a branch that `scope` may link. The branch index spans every
 * user, and branch names repeat everywhere (`main`), so the name alone never
 * links a session.
 */
export async function linkableSessionsOnBranch(ctx: Db, branch: string, scope: LinkScope, limit: number): Promise<Doc<"conversations">[]> {
  const onBranch: Doc<"conversations">[] = await ctx.db
    .query("conversations")
    .withIndex("by_git_branch", (q: any) => q.eq("git_branch", branch))
    .take(limit);
  const linkable: Doc<"conversations">[] = [];
  for (const conv of onBranch) {
    if (await isConversationLinkable(ctx, conv, scope)) linkable.push(conv);
  }
  return linkable;
}

// ── The session a commit names ──

/** The session whose own edit row names this sha: the strong evidence. */
export async function commitRecordedBy(ctx: Db, sha: string): Promise<Id<"conversations"> | undefined> {
  const prefix = sha.slice(0, 7);
  const candidates = await ctx.db
    .query("file_changes")
    .withIndex("by_commit_hash", (q: any) => q.gte("commit_hash", prefix).lte("commit_hash", sha))
    .take(50);
  return candidates.find((row: any) => row.commit_hash && sha.startsWith(row.commit_hash))?.conversation_id;
}

export { extractSessionTrailer };

/**
 * A checkout an agent harness made for an isolated worktree: Claude Code's
 * Agent and Workflow isolation, at `.claude/worktrees/agent-<id>` or
 * `.claude/worktrees/wf_<run>-<n>` on branch `worktree-<that name>`. An agent
 * may switch to a branch it names itself, so the checkout's path decides when
 * known and the branch otherwise. A commit there is the harness's scratch
 * snapshot, not the session's work, so it links to no session until it
 * reaches a real branch.
 */
export function isHarnessScratch(where: { branch?: string | null; root?: string | null }): boolean {
  if (where.root && /\/\.claude\/worktrees\/(agent-|wf_)[^/]*\/?$/.test(where.root)) return true;
  return !!where.branch && /^worktree-(agent-|wf_)/.test(where.branch);
}

/**
 * The session a commit's `Codecast-Session` trailer names, when the claim
 * holds up.
 *
 * The trailer is text anyone who can push may write, so it links only a
 * session isConversationLinkable allows: one the reporting user owns (the
 * checkout path, which knows who reported), or one its team may actually
 * read. A private session routed to the team is neither, so a push naming it
 * links nothing.
 *
 * `current` is the session already on the commit row. The trailer replaces it
 * only when that link is empty, gone, or belongs to the same person, so a
 * trailer can correct a guess about someone's own work but can never take a
 * commit away from another person's session.
 */
export async function conversationFromSessionTrailer(
  ctx: Db,
  message: string | null | undefined,
  scope: LinkScope & { current?: Id<"conversations"> | null },
): Promise<Id<"conversations"> | undefined> {
  const named = extractSessionTrailer(message);
  if (!named) return undefined;
  const id = ctx.db.normalizeId("conversations", named);
  const conv = id ? await ctx.db.get(id) : null;
  if (!conv || !(await isConversationLinkable(ctx, conv, scope))) return undefined;
  if (scope.current && String(scope.current) !== String(conv._id)) {
    const current = await ctx.db.get(scope.current);
    if (current && String(current.user_id) !== String(conv.user_id)) return undefined;
  }
  return conv._id;
}

// ── Folding GitHub state ──

export type CheckEntry = {
  name: string;
  status: string;
  conclusion?: string;
  url?: string;
  updated_at: number;
  external_id?: string;
  // The check suite the run belongs to (check_run.check_suite.id). Re-runs of a
  // workflow keep their suite; a fresh trigger on the same commit gets a new one.
  suite_id?: string;
  // What triggered the suite ("push", "pull_request", ...), learned from the
  // workflow_run delivery for the same suite. Absent for checks that are not
  // GitHub Actions or whose workflow_run has not arrived.
  event?: string;
  // The GitHub App that owns the run (check_run.app.slug: "github-actions",
  // "gitguardian", ...). Present on the check_run payload itself, so it tells
  // an Actions check from another app's before any workflow_run arrives.
  app?: string;
  // What the run reported (check_run.output), kept only for a run that did
  // not pass: its title, summary and detail text are the check's findings,
  // the reason a person opens the Checks tab. Capped by checkOutput.
  output?: CheckOutput;
};

export type CheckOutput = { title?: string; summary?: string; text?: string };

/** Characters kept of a check run's summary and of its detail text. */
export const CHECK_OUTPUT_MAX = { summary: 4000, text: 8000 } as const;

function capped(value: unknown, max: number): string | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.length > max ? `${value.slice(0, max)}\n…` : value;
}

/**
 * The findings a check run reported (GitHub's check_run.output), or undefined
 * when it passed, is still running or reported nothing. A passing run's output
 * is not kept: nobody needs it and every PR row would carry it.
 */
export function checkOutput(run: { conclusion?: string | null; output?: any }): CheckOutput | undefined {
  if (!run.conclusion || PASSING_CONCLUSIONS.has(run.conclusion)) return undefined;
  const output = run.output;
  if (!output) return undefined;
  const kept: CheckOutput = {
    title: capped(output.title, 300),
    summary: capped(output.summary, CHECK_OUTPUT_MAX.summary),
    text: capped(output.text, CHECK_OUTPUT_MAX.text),
  };
  if (!kept.title && !kept.summary && !kept.text) return undefined;
  return Object.fromEntries(Object.entries(kept).filter(([, v]) => v !== undefined)) as CheckOutput;
}

/** The app slug GitHub Actions stamps on every check_run it owns. */
export const GITHUB_ACTIONS_APP = "github-actions";

/** Conclusions GitHub reports that do not mean the check failed. */
export const PASSING_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

/**
 * One word for a head commit's whole check suite:
 * "none" (nothing ran) | "pending" | "failure" | "success".
 *
 * A single failure decides the answer no matter what else is still running,
 * because that is the fact the shepherd must act on first.
 */
export function foldChecksState(checks: CheckEntry[] | undefined | null): string {
  if (!checks || checks.length === 0) return "none";
  let pending = false;
  for (const check of checks) {
    if (check.status !== "completed") { pending = true; continue; }
    if (!check.conclusion) { pending = true; continue; }
    if (!PASSING_CONCLUSIONS.has(check.conclusion)) return "failure";
  }
  return pending ? "pending" : "success";
}

// One spelling for a repository. The rule lives beside the reference parser in
// the shared contracts so the CLI, the web and this backend cannot drift; it is
// re-exported here because every git module already imports from this file.
export { normalizeRepository, repositoryOwner } from "@codecast/shared/contracts";

// The shepherd fold is pure and the web reads it too (the Changes page's In
// review chips), so it lives beside the reference parser.
export { foldShepherdState, type ShepherdPrState } from "@codecast/shared/contracts";

export function prUrl(repository: string, number: number): string {
  return `https://github.com/${repository}/pull/${number}`;
}

export function commitUrl(repository: string, sha: string): string {
  return `https://github.com/${repository}/commit/${sha}`;
}

export function shortSha(sha: string | undefined | null): string {
  return (sha ?? "").slice(0, 7);
}

/** The pull request row for `repository#number`, in any spelling of the repository. */
export async function prByNumber(ctx: Db, repository: string, number: number): Promise<Doc<"pull_requests"> | null> {
  return await ctx.db
    .query("pull_requests")
    .withIndex("by_repository_number", (q: any) => q.eq("repository", normalizeRepository(repository)).eq("number", number))
    .first();
}
