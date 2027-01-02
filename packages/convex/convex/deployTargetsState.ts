// Deploy targets: the commits waiting on main and each target's state, as the
// targets view reads them (docs/architecture/deploys.md DP12), and main's commits
// upserted in order from GitHub or a reporting checkout (DP14).

import type { Doc, Id } from "./_generated/dataModel";
import { SHA_ROWS, commitRowFor, everyTeamsSha, githubContentPatch, outsideRoom, rowsWithin, shaStarts } from "./lib/commitRows";
import { conversationFromSessionTrailer, normalizeRepository, resolveTaskLinksFromText } from "./lib/gitRefs";
import { afterFor, deployStepsOf } from "./deploysView";
import { sendersOf } from "./deploySenders";
import { ciOf } from "./deployTargetsCi";
import { canRedeploySha, commitRowFiles, commitTouchesTarget, groupQueueBySession, isLiveVersionBump, sameSha, type QueueCommit } from "@codecast/shared/contracts/deployTargets";
import { deviceDisplayName } from "@codecast/shared/contracts";
import { liveDeployOf, type DeployPushSummary } from "@codecast/shared/contracts/deploys";
import type { TargetDevPush } from "@codecast/shared/contracts/deployTargets";
import { commitBySha, commitTeamsOf, isSha, rowsOfSha, targetDeploys, workspaceMain } from "./lib/commitOnMain";
import { parseWorkspaceKey } from "./lib/accessKeys";
import { placeBetween, type MainCommit, type MainSlice } from "./lib/mainHistory";
import { repositoryArg, resolveTeamForRepository } from "./lib/repoTeam";
import { ownDevice } from "./lib/ownDevice";
import { linkReaderFor, type LinkReader } from "./lib/access";
import { sessionPriorityReader, type SessionPriority } from "./lib/sessionPriority";
import { deployNoteHeadline, type DeployTargetBehind } from "@codecast/shared/contracts/lineDeploy";

export { commitBySha, commitTeamsOf, rowsOfSha, targetDeploys, workspaceMain };

const DAY = 86_400_000;
/** How far back main is read when no commit says where to start. */
export const MAIN_LOOKBACK = 14 * DAY;
/** Commits on main read for one target's queue. */
const QUEUE_SCAN = 1500;
/** Waiting commits a target's view carries whole, newest first; the rest are counted. */
const QUEUE_SHOWN = 50;
/** Deploys read per target for its history. */
const HISTORY = 12;

// ── the waiting queue and each target's state ────────────────────────────────

/** A commit's place in main's order (commits.main_at), in its repository when named, else in whichever of the workspace's repositories put it on main. */
export async function mainAtOf(ctx: any, workspace: string, repository: string | null | undefined, sha: string): Promise<number | null> {
  if (repository) return (await commitBySha(ctx, workspace, repository, sha))?.main_at ?? null;
  const ordered = (await rowsOfSha(ctx, workspace, sha)).filter((c) => c.main_at != null).map((c) => c.main_at!);
  // Two repositories holding the same sha prefix is no answer.
  return new Set(ordered).size === 1 ? ordered[0] : null;
}

/**
 * The session behind a commit: its Codecast-Session trailer, else the newest session that worked the task it names.
 * A line run's commits and a plain `(ct-N)` subject carry no trailer, but name their task.
 */
export async function commitSession(ctx: any, c: Doc<"commits">, taskCache: Map<string, any>): Promise<{ conversation_id: Id<"conversations">; via: "trailer" | "task" } | null> {
  if (c.conversation_id) return { conversation_id: c.conversation_id, via: "trailer" };
  for (const id of c.task_ids ?? []) {
    const key = String(id);
    if (!taskCache.has(key)) taskCache.set(key, await ctx.db.get(id));
    const t = taskCache.get(key);
    const conv = t?.conversation_ids?.[t.conversation_ids.length - 1] ?? t?.created_from_conversation;
    if (conv) return { conversation_id: conv, via: "task" };
  }
  return null;
}

/** A push is placed by GitHub's clock and a deploy goes live by ours. */
const PLACE_SLACK_MS = 60_000;

/** When a deploy went live, as far as its record says. */
export const wentLiveAt = (d: Pick<Doc<"deploys">, "live_at" | "created_at">): number => d.live_at ?? d.created_at;

/**
 * Where a live commit stands in main's order when the team has no row of its own for it, because the repository's
 * commits went to another team, or to none, when it was pushed. A number and never a row, and only for the team GitHub
 * routes the repository to now. Rows count when a push delivered by GitHub placed them (`main_push`, which only
 * stampMainOrder writes, together with the place): `from_github` and `pushed_by` speak for a row's content and its
 * pusher, and leave a place a checkout reported as it was. Rows that disagree, or too many to read, are no answer. Nor
 * is a place later than `liveBy`, when the commit went live: a push is placed after the commit it lands on, whose own
 * place may have been wrong, and a place too late would hide commits that wait.
 */
async function pushedPlaceOf(ctx: any, workspace: string, repository: string, sha: string, liveBy: number): Promise<number | null> {
  const ws = parseWorkspaceKey(workspace);
  if (ws?.type !== "team" || String(await resolveTeamForRepository(ctx, repository)) !== String(ws.teamId)) return null;
  const s = sha.toLowerCase();
  if (!isSha(s)) return null;
  const room = { rows: SHA_ROWS + 1, bytes: outsideRoom().bytes };
  const rows = await rowsWithin(everyTeamsSha(ctx, shaStarts(s)), room);
  if (room.rows <= 0 || room.bytes <= 0) return null;
  const places = new Set(rows.filter((c) => c.repository === repository && c.main_push !== undefined && c.main_at !== undefined).map((c) => c.main_at!));
  const [place] = places;
  return places.size === 1 && place <= liveBy + PLACE_SLACK_MS ? place : null;
}

/** A live commit's place in main's order: its own row's, else what pushedPlaceOf can say. */
export async function livePlaceOf(ctx: any, workspace: string, repository: string, sha: string, liveBy: number): Promise<number | null> {
  return (await commitBySha(ctx, workspace, repository, sha))?.main_at ?? (await pushedPlaceOf(ctx, workspace, repository, sha, liveBy));
}

/** Why a target whose queue is unknown is sent nothing. The same words whoever else has the repository, since they are stored and sent out. */
export const QUEUE_UNKNOWN = "what waits on main is unknown: this team's record of main does not reach back to the live commit";

/**
 * The workspace's commits on main after `fromSha` (exclusive), up to `toSha` when named, oldest first; past QUEUE_SCAN
 * or the bytes of a read the oldest drop (truncated). `liveBy` says `fromSha` is what a target runs, and since when at the latest: livePlaceOf
 * may then place it without a row of the team's (`borrowed`). The commits are the workspace's own all the same, so those
 * filed under the other team are missing from them: none after a borrowed place is unknown, never "nothing".
 */
export async function mainCommitsAfter(ctx: any, workspace: string, repository: string, fromSha: string | null, toSha?: string | null, liveBy?: number): Promise<{ commits: Doc<"commits">[]; known: boolean; truncated: boolean; borrowed?: true }> {
  const own = fromSha ? (await commitBySha(ctx, workspace, repository, fromSha))?.main_at ?? null : null;
  const from = own ?? (liveBy != null && fromSha ? await pushedPlaceOf(ctx, workspace, repository, fromSha, liveBy) : null);
  if (fromSha && from == null) return { commits: [], known: false, truncated: false };
  const to = toSha ? await commitBySha(ctx, workspace, repository, toSha) : null;
  if (toSha && to?.main_at == null) return { commits: [], known: false, truncated: false };
  const lo = from ?? Date.now() - MAIN_LOOKBACK;
  const { commits, cut } = await workspaceMain(ctx, workspace, repository, { after: lo, upTo: to?.main_at, order: "desc", rows: QUEUE_SCAN });
  const borrowed = !!fromSha && own == null;
  if (borrowed && !commits.length) return { commits: [], known: false, truncated: false };
  return { commits: commits.reverse(), known: true, truncated: cut, ...(borrowed ? { borrowed } : {}) };
}

/** What a viewer may see of a queue commit's session (its title, owner, priority and branch) and of its tasks: only what they may read. */
export type QueueReader = { may: LinkReader["may"]; priorityOf: (conv: Doc<"conversations"> | null) => Promise<SessionPriority | null> };

/** A viewer's QueueReader: each session and task judged on its own access (linkReaderFor). `leftOut`: the sessions an agent is not told of (sessionLeftOut), which read as sessions the viewer may not open. */
export async function queueReaderFor(ctx: any, viewer: Id<"users">, teamId: Id<"teams"> | null, leftOut?: (conv: Doc<"conversations">) => boolean): Promise<QueueReader> {
  const { may } = linkReaderFor(ctx, viewer);
  return {
    may: async (table, doc) => !(table === "conversations" && doc && leftOut?.(doc as Doc<"conversations">)) && may(table, doc),
    priorityOf: await sessionPriorityReader(ctx, viewer, teamId),
  };
}

/**
 * One commit waiting on a target. With a viewer (`reader`), a session or a task they may not read is named by id alone;
 * with none (the auto-deploy sweep) both are read whole, as the sweep only counts and compares.
 */
/** A waiting commit as the queue shows it; its CI is what the target's deciding CI (`ciWorkflow`) says. */
export async function queueCommitOf(ctx: any, workspace: string, c: Doc<"commits">, convCache: Map<string, any>, taskCache: Map<string, any>, reader?: QueueReader, ciWorkflow?: string): Promise<QueueCommit> {
  let session: QueueCommit["session"] = null;
  let readable: Doc<"conversations"> | null = null;
  const owner = await commitSession(ctx, c, taskCache);
  if (owner) {
    const key = String(owner.conversation_id);
    if (!convCache.has(key)) convCache.set(key, await ctx.db.get(owner.conversation_id));
    const conv = convCache.get(key);
    readable = !reader || (await reader.may("conversations", conv)) ? conv : null;
    const priority = readable && reader ? await reader.priorityOf(readable) : null;
    session = {
      conversation_id: key, short_id: key.slice(0, 7), title: readable?.title ?? null,
      ...(readable?.user_id ? { user_id: String(readable.user_id) } : {}),
      // Always said, null when none: the web store merges rows, and an absent key would keep a removed priority.
      priority,
      ...(owner.via === "task" ? { via: "task" as const } : {}),
    };
  }
  const tasks = [];
  for (const id of c.task_ids ?? []) {
    const key = String(id);
    if (!taskCache.has(key)) taskCache.set(key, await ctx.db.get(id));
    const t = !reader || (await reader.may("tasks", taskCache.get(key))) ? taskCache.get(key) : null;
    tasks.push({ task_id: key, short_id: t?.short_id ?? null, title: t?.title ?? null });
  }
  const ci = await ciOf(ctx, workspace, c.repository!, c.sha, ciWorkflow);
  const facts = await commitFacts(ctx, c, readable);
  return {
    sha: c.sha,
    // Whole in practice; bounded so a pathological one-line message cannot bloat a deploy record.
    subject: c.message.split("\n")[0].slice(0, 1000),
    at: c.main_at ?? c.timestamp,
    // Queue commits come off main's order (mainCommitsAfter reads main past a main_at), so every one has it.
    main_at: c.main_at!,
    author: c.author_login ?? c.author_name ?? null,
    session,
    tasks,
    ...facts,
    ci: ci.state,
    ci_url: ci.url,
  };
}

const DEFAULT_BRANCHES = new Set(["main", "master", "HEAD"]);

/** The branch a commit came from: its pull request's head, else the branch its session worked on; the default branch names nothing. */
function branchOf(pr: Doc<"pull_requests"> | null, conv: { git_branch?: string } | null): string | null {
  const branch = pr?.head_ref ?? conv?.git_branch ?? null;
  return branch && !DEFAULT_BRANCHES.has(branch) ? branch : null;
}

/** The "(#N)" a subject ends with. */
const subjectPrNumber = (c: Pick<Doc<"commits">, "message">): number | null => {
  const n = /\(#(\d+)\)\s*$/.exec(c.message.split("\n")[0])?.[1];
  return n ? Number(n) : null;
};

/** Whether a commit is a pull request's squash merge: the pull request's merge commit, or the PR its row records. */
const squashOf = (c: Pick<Doc<"commits">, "sha" | "pr_number">, pr: Pick<Doc<"pull_requests">, "number" | "merge_commit_sha">) => pr.merge_commit_sha === c.sha || c.pr_number === pr.number;

/**
 * The pull request a commit on main came from, and whether the commit is its squash merge (squashOf). A linked pull
 * request (pr_id) holds the commit, squashed or not. A PR the row records or its subject names counts only as its
 * squash merge: a "(#N)" alone proves nothing, since a revert's subject names the pull request it undoes.
 */
async function commitPr(ctx: any, c: Doc<"commits">): Promise<{ pr: Doc<"pull_requests">; squash: boolean } | null> {
  if (c.pr_id) {
    const pr: Doc<"pull_requests"> | null = await ctx.db.get(c.pr_id);
    return pr ? { pr, squash: squashOf(c, pr) } : null;
  }
  const n = c.pr_number ?? subjectPrNumber(c);
  if (n == null || !c.repository) return null;
  const pr: Doc<"pull_requests"> | null = await ctx.db.query("pull_requests").withIndex("by_repository_number", (q: any) => q.eq("repository", normalizeRepository(c.repository!)).eq("number", n)).first();
  return pr && squashOf(c, pr) ? { pr, squash: true } : null;
}

/**
 * A commit's lines added and removed, or null when nothing recorded them: its files' counts when they carry any (a
 * checkout's numstat, GitHub's commit API), else its squash merge's pull request's. A push webhook names files with no
 * line counts (its row's `insertions` counts files) and a main commit a checkout reported stores zeros, so the row's
 * own `insertions`/`deletions` are never read as lines.
 */
function commitLines(c: Pick<Doc<"commits">, "files">, squashed: Pick<Doc<"pull_requests">, "additions" | "deletions"> | null): { insertions: number; deletions: number } | null {
  const files = c.files ?? [];
  if (files.some((f) => f.additions || f.deletions)) return { insertions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0) };
  return squashed?.additions != null && squashed.deletions != null ? { insertions: squashed.additions, deletions: squashed.deletions } : null;
}

/**
 * What a Deploys row shows of a commit beyond its subject: its lines, its pull request's number and its branch, from one
 * read of its pull request. `conv`: its session, only when the viewer may read it.
 */
export async function commitFacts(ctx: any, c: Doc<"commits">, conv: { git_branch?: string } | null): Promise<{ insertions?: number; deletions?: number; pr_number: number | null; branch: string | null }> {
  const found = await commitPr(ctx, c);
  const lines = commitLines(c, found?.squash ? found.pr : null);
  return { ...(lines ?? {}), pr_number: c.pr_number ?? found?.pr.number ?? null, branch: branchOf(found?.pr ?? null, conv) };
}

/** Commits on main as a deploy's record keeps them, each with the session behind it (commitSession) and the tasks it links. */
export async function deployCommitsOf(ctx: any, rows: Doc<"commits">[]) {
  const taskCache = new Map<string, any>();
  const out = [];
  for (const c of rows) {
    const owner = await commitSession(ctx, c, taskCache);
    out.push({
      sha: c.sha,
      subject: c.message.split("\n")[0].slice(0, 1000),
      ...(c.author_login || c.author_name ? { author: c.author_login ?? c.author_name } : {}),
      ...(owner ? { conversation_id: owner.conversation_id } : {}),
      ...(c.task_ids?.length ? { task_ids: c.task_ids } : {}),
    });
  }
  return out;
}

export function pushSummary(d: Doc<"deploys">): DeployPushSummary {
  return { dirty: d.dirty ?? null, machine: d.machine ?? null, pushed_via: d.pushed_via ?? null, adds_count: d.adds?.length ?? 0, drops_count: d.drops?.length ?? 0 };
}

type DeployAfterCounts = { new_errors: number; regressions: number; reopened: number; quiet: boolean; open: boolean };

/**
 * A deploy as the targets view lists it: the sessions and tasks behind the commits it carried (and the tasks a line
 * deploy carries), and what happened after it went live, in counts (deploysView.afterFor).
 */
export async function deployLine(ctx: any, d: Doc<"deploys">, caches: { conv: Map<string, any>; task: Map<string, any> }, after?: DeployAfterCounts | null, reader?: QueueReader) {
  const sessions = [];
  for (const id of new Set((d.commits ?? []).flatMap((c) => (c.conversation_id ? [String(c.conversation_id)] : [])))) {
    if (!caches.conv.has(id)) caches.conv.set(id, await ctx.db.get(id as Id<"conversations">));
    const conv = caches.conv.get(id) ?? null;
    // With a viewer, a session they may not read is named by id alone, as in the queue.
    const title = !reader || (await reader.may("conversations", conv)) ? conv?.title ?? null : null;
    sessions.push({ conversation_id: id, short_id: id.slice(0, 7), title });
  }
  const tasks = [];
  for (const id of new Set([...(d.commits ?? []).flatMap((c) => (c.task_ids ?? []).map(String)), ...d.carries.flatMap((c) => (c.task_id ? [String(c.task_id)] : []))])) {
    if (!caches.task.has(id)) caches.task.set(id, await ctx.db.get(id as Id<"tasks">));
    const t = caches.task.get(id);
    if (t && (!reader || (await reader.may("tasks", t)))) tasks.push({ task_id: id, short_id: t.short_id ?? null, title: t.title ?? null });
  }
  return {
    _id: String(d._id),
    short_id: d.short_id,
    ...(d.client_key ? { client_key: d.client_key } : {}),
    target: d.target,
    repository: d.repository ?? null,
    status: d.status,
    trigger: d.trigger,
    action: d.action ?? "deploy",
    rollback_of: d.rollback_of ?? null,
    sha: d.sha ?? null,
    previous_sha: d.previous_sha ?? null,
    version: d.version ?? null,
    url: d.url ?? null,
    source: d.source,
    started_by: d.started_by?.name ?? null,
    note: d.note ?? null,
    ...(d.no_runner ? { no_runner: true } : {}),
    ...(d.path_cancelled ? { path_cancelled: true } : {}),
    // A list row counts the names; the deploy itself (deploysView.shapeView) lists them.
    ...pushSummary(d),
    commits: d.commits?.length ?? 0,
    sessions,
    tasks,
    after: after ?? null,
    run_id: d.run_id ? String(d.run_id) : null,
    created_at: d.created_at,
    live_at: d.live_at ?? null,
    finished_at: d.finished_at ?? null,
  };
}

/** Deploys read for the ones that took a push out before it was heard. */
const DEPLOYS_SINCE_MAX = 500;

/** The repository's live deploys that can hold a commit placed on main at `at`, first live first: a deploy goes out after its push, or shortly before it (deploy.sh runs first). */
export async function liveDeploysSince(ctx: any, repository: string, at: number): Promise<Doc<"deploys">[]> {
  const rows: Doc<"deploys">[] = await ctx.db
    .query("deploys")
    .withIndex("by_repository_created", (q: any) => q.eq("repository", repository).gte("created_at", at - 60 * 60_000))
    .order("asc")
    .take(DEPLOYS_SINCE_MAX);
  return rows.filter((d) => d.status === "live" && d.sha).sort((a, b) => (a.live_at ?? a.created_at) - (b.live_at ?? b.created_at));
}

/** Whether a live deploy was made at one of these commits before it had a place on main, so nothing it carried is on it yet. */
export const awaitsPlace = (d: Doc<"deploys">, shas: string[]): boolean => d.cut_at == null && shas.some((s) => sameSha(s, d.sha!));

/** A target's dev pushes, the one saved last first; `after` keeps those saved since then. */
export async function targetDevPushes(ctx: any, workspace: string, target: string, take: number, after?: number): Promise<Doc<"dev_pushes">[]> {
  return await ctx.db
    .query("dev_pushes")
    .withIndex("by_workspace_target_live", (q: any) => {
      const range = q.eq("workspace", workspace).eq("target", target);
      return after == null ? range : range.gt("live_at", after);
    })
    .order("desc")
    .take(take);
}

/** Whether a dev push of the repository saved after a deploy went live: prod runs someone's working tree on top of it. */
export async function devPushedOver(ctx: any, d: Doc<"deploys">): Promise<boolean> {
  const rows = await targetDevPushes(ctx, d.workspace, d.target, 5, d.live_at ?? d.created_at);
  return rows.some((p) => !p.repository || !d.repository || p.repository === d.repository);
}

/**
 * Uncommitted work prod runs on top of a target's live deploy: the dev push saved last after the deploy went live, or
 * null when there is none (a deploy since put the committed tree back).
 */
export async function devPushOver(ctx: any, t: Pick<Doc<"deploy_targets">, "workspace" | "name" | "repository">, live: Doc<"deploys"> | null): Promise<TargetDevPush | null> {
  const rows = await targetDevPushes(ctx, t.workspace, t.name, 10, live ? live.live_at ?? live.created_at : undefined);
  const p = rows.find((x) => !x.repository || x.repository === t.repository);
  if (!p) return null;
  return { sha: p.sha, machine: p.machine ?? null, by: p.started_by?.name ?? null, at: p.live_at, dirty: p.dirty, adds_count: p.adds.length, drops_count: p.drops.length };
}

/**
 * Who publishes a target and the machine its sends run on, named: a change run on another person's machine cannot
 * send it, and its stop says whose machine can (awaitDeploy.ts).
 */
export async function publisherOf(ctx: any, t: Pick<Doc<"deploy_targets">, "publisher_user_id" | "device_id">): Promise<{ name: string | null; machine: string | null }> {
  const user = await ctx.db.get(t.publisher_user_id);
  const device = t.device_id
    ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", t.publisher_user_id).eq("device_id", t.device_id)).first()
    : null;
  // A row with no daemon label (never beat) has no generated name; a name a person typed still counts.
  return { name: user?.name ?? user?.github_username ?? null, machine: typeof device?.label === "string" ? deviceDisplayName(device) : (device?.display_name ?? null) };
}

/**
 * How the viewer can roll a target back, as the CLI and the Deploys page are answered (deployRollback,
 * deployTargetRequest). `can_rollback`: by some way. A pause holder goes through codecast's rollback, which pauses
 * first, on a target whose deploys run as a workflow with rollback_inputs or that a machine runs with a rollback
 * command. `can_rollback_unpaused`: the machine is the viewer's, so the target's own rollback command goes to it as a
 * plain request, with no pause; nobody else's such request is accepted.
 */
async function rollbackWays(ctx: any, t: Doc<"deploy_targets">, viewer: Id<"users"> | undefined, pauseHolder: boolean): Promise<{ can_rollback: boolean; can_rollback_unpaused: boolean }> {
  if (t.runs !== "here") return { can_rollback: false, can_rollback_unpaused: false };
  if (t.workflow) return { can_rollback: pauseHolder && !!t.rollback_inputs, can_rollback_unpaused: false };
  if (!t.rollback || !t.device_id || !t.root) return { can_rollback: false, can_rollback_unpaused: false };
  const owns = !!viewer && !!(await ownDevice(ctx, viewer, t.device_id));
  return { can_rollback: pauseHolder || owns, can_rollback_unpaused: owns };
}

/**
 * What waits on main for a target after the sha it runs: main's commits after it, those that touch the target, and of
 * those the ones that wait, which leaves out the release's own version bump for the version now live, committed to main
 * after its cut. The targets view and the line's stage (targetBehind) both count by this, so they cannot disagree.
 * When the place it counts from is borrowed and none of the team's own commits wait, one filed under the other team may:
 * that is unknown too.
 */
export async function waitingOn(ctx: any, t: Doc<"deploy_targets">, sha: string | null, version: string | null | undefined, liveBy?: number) {
  // No history scan for jobs that exempt every path. Their input comes from another deploy.
  const after: Awaited<ReturnType<typeof mainCommitsAfter>> = commitTouchesTarget(t, null) ? await mainCommitsAfter(ctx, t.workspace, t.repository, sha, null, liveBy)
    : { commits: [], known: true, truncated: false };
  const touching = after.commits.filter((c) => commitTouchesTarget(t, commitRowFiles(c)));
  const waiting = touching.filter((c) => !isLiveVersionBump(t, { subject: c.message, files: commitRowFiles(c) }, version ?? undefined));
  if (after.borrowed && !waiting.length) return { after: { commits: [], known: false, truncated: false }, touching: [], waiting: [] };
  return { after, touching, waiting };
}

/** One target's state: live, going out, recent history, and what waits on main. */
export async function targetState(ctx: any, t: Doc<"deploy_targets">, viewer?: Id<"users">, pauseHolder = false, leftOut?: (conv: Doc<"conversations">) => boolean) {
  const direct = t.runs === "here" && !(t.repository === "codecast-sh/codecast" && t.name === "cli-finalize");
  const deploys = await targetDeploys(ctx, t.workspace, t.name);
  const deploysHere = deploys.filter((d) => !d.repository || d.repository === t.repository);
  const live = liveDeployOf(deploysHere) ?? null;
  const open = deploysHere.find((d) => d.status === "requested" || d.status === "running") ?? null;
  const convCache = new Map<string, any>();
  const taskCache = new Map<string, any>();
  const caches = { conv: convCache, task: taskCache };
  const history = deploysHere.slice(0, HISTORY);
  const aftermath = await afterFor(ctx, t.workspace, live && !history.includes(live) ? [...history, live] : history, Date.now());
  const countsOf = (d: Doc<"deploys">): DeployAfterCounts | null => {
    const a = aftermath.get(String(d._id));
    return a ? { new_errors: a.new_errors, regressions: a.regressions, reopened: a.reopened, quiet: a.quiet, open: a.open } : null;
  };
  const { after, touching, waiting } = await waitingOn(ctx, t, live?.sha ?? null, live?.version, live ? wentLiveAt(live) : undefined);
  const skipped = after.commits.length - touching.length;
  const head = after.commits[after.commits.length - 1] ?? null;
  const headCi = head ? await ciOf(ctx, t.workspace, t.repository, head.sha, t.ci_workflow) : live?.sha ? await ciOf(ctx, t.workspace, t.repository, live.sha, t.ci_workflow) : null;
  // The newest commits are shown whole, with their session, tasks and CI; the rest are counted.
  const shown: QueueCommit[] = [];
  // What the viewer may see of each session: its title, owner, priority and branch only when they may read it.
  const ws = parseWorkspaceKey(t.workspace);
  const reader = viewer ? await queueReaderFor(ctx, viewer, ws?.type === "team" ? ws.teamId : null, leftOut) : undefined;
  for (const c of waiting.slice(-QUEUE_SHOWN).reverse()) shown.push(await queueCommitOf(ctx, t.workspace, c, convCache, taskCache, reader, t.ci_workflow));
  return {
    name: t.name,
    label: t.label ?? null,
    about: t.about ?? null,
    internal: !!t.internal,
    repository: t.repository,
    runs: t.runs,
    policy: t.policy,
    live_reader: t.live,
    command: t.command ?? null,
    rollback: t.rollback ?? null,
    // A target whose deploys run as a workflow rolls back through codecast's own rollback (DP19), with these inputs.
    workflow: t.workflow ?? null,
    rollback_inputs: t.rollback_inputs ?? null,
    paths: t.paths,
    unless: t.unless ?? [],
    can_deploy: direct && !!t.command && sendersOf(t).length > 0,
    can_redeploy_sha: direct && canRedeploySha(t),
    ...(await rollbackWays(ctx, t, viewer, pauseHolder)),
    device_id: t.device_id ?? null,
    publisher_user_id: String(t.publisher_user_id),
    publisher: await publisherOf(ctx, t),
    live: live ? await deployLine(ctx, live, caches, countsOf(live), reader) : null,
    dev_push: await devPushOver(ctx, t, live),
    // Its commits' shas too: one sent at a commit that touches none of the target's paths says what it sends by these
    // (splitQueue), as the Deploys page reads them from the team's deploys.
    open: open ? { ...(await deployLine(ctx, open, caches, undefined, reader)), steps: open.run_id ? await deployStepsOf(ctx, open.run_id) : [], commit_rows: (open.commits ?? []).map((c) => ({ sha: c.sha })) } : null,
    history: await Promise.all(history.map((d) => deployLine(ctx, d, caches, countsOf(d), reader))),
    last_read: t.last_read ?? null,
    // Why the automatic deploy last sent nothing, and whether it is past its deadline behind main (deployBehind.ts).
    auto_held: t.auto_held ?? null,
    behind: t.behind ?? null,
    queue: {
      // False when the live sha is not on main as codecast knows it (no deploy yet, or main's order not backfilled).
      known: after.known,
      // The live commit it counts after: a reader holding a newer live deploy knows this queue is behind it.
      after_sha: live?.sha ?? null,
      truncated: after.truncated,
      commits: waiting.length,
      // Commits on main after the live sha that touch none of this target's paths: they ship nothing here.
      untouched: skipped,
      head_sha: head?.sha ?? live?.sha ?? null,
      // CI on main's newest commit: what a deploy now would send.
      head_ci: headCi?.state ?? "none",
      head_ci_url: headCi?.url ?? null,
      shown: shown.length,
      groups: groupQueueBySession(shown),
    },
  };
}


/**
 * Write commits of main in git's order (oldest first) onto the team's own rows, each in its place in main's order:
 * between the commits on record around it (placeBetween). One on record keeps its place. `prev`, `next` and `left` say
 * what stands around the slice (lib/mainHistory.slicesOf).
 *
 * `source` is whose word they are. GitHub's (a backfill, a read-back) settles a row's content and marks it
 * `from_github`, so no checkout's word replaces it; a commit it names without its files only takes its place. A
 * checkout's (a repository no installation routes) fills in what a row lacks and marks nothing, so the diff a checkout
 * answers with still lands on it and one already there stays.
 */
export async function upsertMainCommits(ctx: any, args: { source: "github" | "checkout"; repository: string; team_id: Id<"teams">; branch: string } & MainSlice<MainCommit>) {
  {
    const repository = normalizeRepository(args.repository);
    let inserted = 0;
    let ordered = 0;
    const placed: Id<"commits">[] = [];
    const workspace = `team:${args.team_id}`;
    const outside = outsideRoom();
    const rows: Array<Doc<"commits"> | null> = [];
    for (const c of args.commits) {
      const row = await commitRowFor(ctx, { sha: c.sha, repository, teamId: args.team_id, outside });
      // The team may have a session's row of the commit beside the one main's order is on.
      rows.push(row && row.main_at == null ? (await commitBySha(ctx, workspace, repository, c.sha)) ?? row : row);
    }
    const placeOf = async (sha: string | undefined) => (sha ? (await commitBySha(ctx, workspace, repository, sha))?.main_at : undefined);
    const after = await placeOf(args.next);
    let at = (await placeOf(args.prev)) ?? 0;
    for (const [i, c] of args.commits.entries()) {
      const existing = rows[i];
      if (existing?.main_at != null) at = existing.main_at;
      else {
        const next = rows.findIndex((r, n) => n > i && r?.main_at != null);
        at = next < 0 ? placeBetween(at, after, rows.length - 1 - i + (args.left ?? 0), c.at) : placeBetween(at, rows[next]!.main_at, next - 1 - i, c.at);
      }
      const files = c.files?.map((filename) => ({ filename, status: "modified", additions: 0, deletions: 0, changes: 0 }));
      const content = { message: c.message, author_name: c.author_name, author_email: c.author_email, timestamp: c.at, files_changed: files?.length ?? 0, insertions: 0, deletions: 0, files };
      if (existing) {
        const patch: Partial<Doc<"commits">> = args.source === "github" ? (files ? githubContentPatch(existing, content) : {})
          : !existing.files?.length && files && (files.length || !existing.files) ? { files } : {};
        if (!existing.repository) patch.repository = repository;
        if (!existing.team_id) patch.team_id = args.team_id;
        if (existing.main_at == null) { patch.main_at = at; ordered++; placed.push(existing._id); }
        if (!existing.conversation_id) {
          const conv = await conversationFromSessionTrailer(ctx, c.message, { teamId: args.team_id, current: undefined });
          if (conv) patch.conversation_id = conv;
        }
        if (Object.keys(patch).length) await ctx.db.patch(existing._id, patch);
        continue;
      }
      const conv = await conversationFromSessionTrailer(ctx, c.message, { teamId: args.team_id, current: undefined });
      const links = await resolveTaskLinksFromText(ctx, { teamId: args.team_id }, c.message, args.branch);
      placed.push(await ctx.db.insert("commits", {
        sha: c.sha,
        ...content,
        ...(args.source === "github" ? { from_github: true as const } : {}),
        repository,
        team_id: args.team_id,
        branch: args.branch,
        ...(c.author_login ? { author_login: c.author_login } : {}),
        ...(conv ? { conversation_id: conv } : {}),
        ...(links.task_ids.length ? { task_ids: links.task_ids } : {}),
        main_at: at,
      }));
      inserted++;
      ordered++;
    }
    return { inserted, ordered, placed };
  }
}

/** Commits kept on one deploy's record. */
export const COMMITS_MAX = 200;

export { repositoryArg };

export async function targetRows(ctx: any, workspace: string, repository?: string): Promise<Doc<"deploy_targets">[]> {
  const rows: Doc<"deploy_targets">[] = await ctx.db
    .query("deploy_targets")
    .withIndex("by_workspace_repository", (q: any) => (repository ? q.eq("workspace", workspace).eq("repository", repository) : q.eq("workspace", workspace)))
    .take(200);
  return rows.filter((r) => !r.retired_at);
}

/** What a target runs: its live reader's last read (a health or version endpoint), which a box restarted on an old image
 *  moves back with no deploy, else its last live deploy's commit. A reader that stopped answering keeps the last sha it
 *  saw, so a deploy that went live after that read is the newer word. `live_by` is when its deploy went live, absent when
 *  only the reader names the commit: a read says it runs now, not since when. */
export function runningOf(t: Doc<"deploy_targets">, live: Doc<"deploys"> | null): { sha: string | null; version?: string; read_at: number | null; live_by?: number } {
  const outrun = !!t.last_read?.error && t.last_read.sha_at !== undefined && !!live?.sha && (live.live_at ?? live.created_at) > t.last_read.sha_at;
  const deployed = live ? wentLiveAt(live) : undefined;
  return t.last_read?.sha && !outrun
    ? { sha: t.last_read.sha, version: t.last_read.version ?? live?.version, read_at: t.last_read.at, live_by: live?.sha && sameSha(live.sha, t.last_read.sha) ? deployed : undefined }
    : { sha: live?.sha ?? null, version: live?.version, read_at: null, live_by: deployed };
}

/**
 * How far a line's deploy target is behind main, for `cast line deploy` (ct-114502). A stage that lists only the
 * shipped fixes no live deploy carried says nothing is waiting while production sits commits behind main and every
 * deploy fails at its gate: 29 did over ten hours on Dec 18-19 while the stage said every fix was live. With no sha
 * production is known to run (runningOf), how far behind it is stays unknown.
 */
export async function targetBehind(ctx: any, workspace: string, target: string | null | undefined): Promise<DeployTargetBehind | null> {
  const name = target?.trim().toLowerCase();
  const t = name ? (await targetRows(ctx, workspace)).find((r) => r.name === name) : undefined;
  if (!t) return null;
  const deploys = (await targetDeploys(ctx, workspace, t.name)).filter((d) => !d.repository || d.repository === t.repository);
  const live = liveDeployOf(deploys) ?? null;
  const { sha, version, read_at, live_by } = runningOf(t, live);
  // No sha at all (no read, no live deploy): main's last two weeks would be counted, which measures nothing.
  const { after, waiting } = sha ? await waitingOn(ctx, t, sha, version, live_by) : { after: null, waiting: [] };
  const failed = deploys.filter((d) => d.status === "failed" && d.created_at > (live?.created_at ?? 0));
  return {
    target: t.name,
    repository: t.repository,
    live_sha: sha,
    read_at,
    behind: after?.known ? waiting.length : null,
    head_sha: after?.commits.at(-1)?.sha ?? sha,
    failed: failed.length,
    failures: failed.slice(0, 5).map((d) => ({ short_id: d.short_id, sha: d.sha ?? null, at: d.finished_at ?? d.updated_at, reason: deployNoteHeadline(d.note) })),
  };
}
