// What a deploy carried: the shipped fixes a workspace merged over the merge
// window, and the rule that assigns them to the deploy that sent them out. Read
// by deploys.ts (a marker's carries, the waiting set) and by deploysBackfill.ts.
// A deploy that goes live also completes the change runs that stopped at Deploy
// waiting for it (completeLiveRuns).

import { v } from "convex/values";
import { internalMutation } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { PAGE_BYTES, rowsWithin } from "./lib/commitRows";
import { extractTaskShortIds } from "./lib/gitRefs";
import type { DeployRow } from "@codecast/shared/contracts/causeHistory";
import { formatSessionMessage } from "@codecast/shared/contracts";
import { runSenderName } from "@codecast/shared/contracts/runSender";
import { commitBySha, mainAtOf, workspaceMain } from "./deployTargetsState";
import { landingFiles } from "./lib/commitOnMain";
import { DAY, carriedBy, normalizeDeployTarget, type DeployMerge } from "@codecast/shared/contracts/deploys";
import { reachOf } from "./deployReach";
import { workspaceGrantsAccess } from "./lib/access";
import { taskStillOf } from "./lib/changeTasks";
import { runWorkflowOf } from "./lib/runGraph";
import { patchTask } from "./lib/taskWrite";
import { enqueuePendingMessage } from "./pendingMessages";
import { carriedIds, holdsCarried } from "./lib/carriedWork";
import { settleRunWork } from "./lib/runTaskEnd";
import { settleWorkOf } from "./lib/taskChanges";
import { internal } from "./_generated/api";
import { workspaceKeyHasFeature } from "./lib/teamFeatureGuard";
import { HANDED_EXIT } from "@codecast/shared/contracts/mergeOff";
import { deployStopOf } from "@codecast/shared/contracts/deployStop";
import { distinctShortRef } from "./conversationSessionLookup";
import { withdrawWithCard } from "./sessionDecisions";
import { runBehindPullRequest } from "./lib/runRepository";

/** How far back merges are read for the waiting set and a marker's carries. */
const MERGE_WINDOW_MS = 90 * DAY;
/** Merged runs read per workspace (by_workspace_merged). */
const MERGES_SCAN = 400;
/** Deploys a project's list and a marker's reconcile read. */
const DEPLOYS_SCAN = 300;

export const sameSha = (a?: string | null, b?: string | null) =>
  !!a && !!b && a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

/** A deploy row as the history's carry rule reads it. */
export function deployRowOf(d: Doc<"deploys">): DeployRow {
  return {
    _id: String(d._id),
    project_id: d.project_id ? String(d.project_id) : null,
    at: d.live_at ?? d.created_at,
    sha: d.sha ?? null,
    cut_at: d.cut_at ?? null,
    repository: d.repository ?? null,
    surface: d.target,
    environment: null,
    version: d.version ?? null,
    source: d.source,
    via: d.repository ? "repository" : "source",
    title: deployTitle(d),
    url: d.url ?? null,
  };
}

export function deployTitle(d: Pick<Doc<"deploys">, "target" | "sha" | "version">): string {
  const v = d.sha ? d.sha.slice(0, 10) : d.version;
  return v ? `Deployed ${v} to ${d.target}` : `Deploy to ${d.target}`;
}

// ── merges: the shipped fixes a deploy can carry ─────────────────────────────

/** Stands for the run of a change that landed with no run's merge. */
const CHANGE_LANDED = "change:";
const str = (id: unknown) => (id ? String(id) : undefined);
const workOf = (change: Id<"code_changes"> | undefined, task: Id<"tasks"> | undefined) => ({ ...(change ? { change_id: String(change) } : {}), ...(task ? { task_id: String(task) } : {}) });

/**
 * Every run in a workspace with a recorded merge (workflow_runs.merge)
 * over the merge window, with its problem's project and the card that shipped
 * it, then the changes and the tasks that landed outside a run's merge.
 */
export async function workspaceMerges(ctx: any, workspace: string, now: number): Promise<DeployMerge[]> {
  return (await workspaceMergeWindow(ctx, workspace, now)).merges;
}

/** The workspace's merges and the time they are complete from: the window's start, or the oldest a full scan reached. */
export async function workspaceMergeWindow(ctx: any, workspace: string, now: number): Promise<{ merges: DeployMerge[]; from: number }> {
  const since = now - MERGE_WINDOW_MS;
  const runs = await ctx.db
    .query("workflow_runs")
    .withIndex("by_workspace_merged", (q: any) => q.eq("workspace", workspace).gte("merge.at", since))
    .order("desc")
    .take(MERGES_SCAN);
  const out: DeployMerge[] = [];
  const taskProject = new Map<string, string | undefined>();
  const projectOf = async (id: Id<"tasks"> | undefined) => {
    if (!id) return undefined;
    if (!taskProject.has(String(id))) taskProject.set(String(id), str((await ctx.db.get(id))?.project_id));
    return taskProject.get(String(id));
  };
  for (const r of runs) {
    if (!r.merge?.sha || !(r.change_id || r.task_id) || r.merge.at < since) continue;
    out.push({
      run_id: String(r._id),
      ...workOf(r.change_id, r.task_id),
      ...(r.gate_decision_id ? { decision_id: String(r.gate_decision_id) } : {}),
      project_id: await projectOf(r.task_id),
      sha: r.merge.sha,
      branch: r.merge.branch,
      into: r.merge.into,
      at: r.merge.at,
      ...(r.merge.pr_url ? { pr_url: r.merge.pr_url } : {}),
    });
  }
  // A change that landed with no run's merge (a direct push, a pull request merged by hand, a run that left before its
  // landing was seen).
  const changes: Doc<"code_changes">[] = await ctx.db
    .query("code_changes")
    .withIndex("by_workspace_landed", (q: any) => q.eq("workspace", workspace).gte("landed_at", since))
    .order("desc")
    .take(MERGES_SCAN);
  for (const c of changes) {
    if (!c.landed_sha || !c.landed_at || holdsCarried(out, workOf(c._id, c.task_id))) continue;
    out.push({
      run_id: `${CHANGE_LANDED}${c._id}`,
      ...workOf(c._id, c.task_id),
      project_id: await projectOf(c.task_id),
      ...(c.repository ? { repository: c.repository } : {}),
      sha: c.landed_sha,
      branch: c.branch ?? "",
      into: "main",
      at: c.landed_at,
      ...(c.repository && c.pr_number ? { pr_url: `https://github.com/${c.repository}/pull/${c.pr_number}` } : {}),
    });
  }
  // A fix that reached the default branch outside a run's merge step (a commit naming the problem, a pull request
  // merged by hand): tasks.landed, the merge the problem's history reads too (web problemPage fixMerges).
  const merged = new Set(out.map((m) => m.task_id));
  const landed = await ctx.db
    .query("tasks")
    .withIndex("by_workspace_landed", (q: any) => q.eq("workspace", workspace).gte("landed.at", since))
    .order("desc")
    .take(MERGES_SCAN);
  for (const t of landed) {
    if (!t.landed?.sha || merged.has(String(t._id))) continue;
    out.push({
      run_id: t.workflow_run_id ? String(t.workflow_run_id) : `landed:${t._id}`,
      task_id: String(t._id),
      ...(t.project_id ? { project_id: String(t.project_id) } : {}),
      sha: t.landed.sha,
      branch: t.landed.branch,
      into: t.landed.branch,
      at: t.landed.at,
      ...(t.landed.url ? { pr_url: t.landed.url } : {}),
    });
  }
  // A scan that filled up stops short of the window: merges older than its oldest row may be missing.
  let from = since;
  if (runs.length === MERGES_SCAN) from = Math.max(from, runs[runs.length - 1].merge.at);
  if (landed.length === MERGES_SCAN) from = Math.max(from, landed[landed.length - 1].landed.at);
  if (changes.length === MERGES_SCAN) from = Math.max(from, changes[changes.length - 1].landed_at!);
  return { merges: out, from };
}

/** A merge's run as a carry stores it: only a real run id. */
export const runIdOf = (id: string | undefined) => (id && !id.startsWith("landed:") && !id.startsWith(CHANGE_LANDED) ? (id as Id<"workflow_runs">) : undefined);

/** The deploys of a workspace, newest first. */
export async function workspaceDeploys(ctx: any, workspace: string, take = DEPLOYS_SCAN): Promise<Doc<"deploys">[]> {
  return await ctx.db
    .query("deploys")
    .withIndex("by_workspace_created", (q: any) => q.eq("workspace", workspace))
    .order("desc")
    .take(take);
}

export const isLiveDeploy = (d: Doc<"deploys">) => d.status === "live";

/** A merge belongs to a deploy's scope when its project matches, or the deploy names no project. */
const mergeInScope = (m: DeployMerge, projectId: string | null) => !projectId || !m.project_id || m.project_id === projectId;

/** The targets the workspace's lines deploy to: each project's line profile `[line.deploy] target`. */
export async function lineDeployTargets(ctx: any, workspace: string): Promise<Set<string>> {
  const projects = await ctx.db.query("projects").withIndex("by_workspace", (q: any) => q.eq("workspace", workspace)).take(500);
  return new Set(projects.flatMap((p: any) => (p.line_profile?.deploy?.command ? [normalizeDeployTarget(p.line_profile.deploy.target) ?? "deploy"] : [])));
}

/** The place on main (cut_at) of the live deploy before this one on its target, when it has one. */
export async function previousCut(ctx: any, d: Doc<"deploys">, cuts?: ReadonlyMap<string, number>): Promise<number | null> {
  const at = d.live_at ?? d.created_at;
  const earlier: Doc<"deploys">[] = await ctx.db
    .query("deploys")
    .withIndex("by_workspace_target_created", (q: any) => q.eq("workspace", d.workspace).eq("target", d.target).lte("created_at", d.created_at))
    .order("desc")
    .take(30);
  for (const x of earlier) {
    if (x._id === d._id || x.status !== "live" || (x.live_at ?? x.created_at) > at) continue;
    const cut = x.cut_at ?? cuts?.get(String(x._id));
    if (cut != null) return cut;
  }
  return null;
}

/** Commits a deploy's range on main may hold before the rest are left out. */
const RANGE_COMMITS_MAX = 2000;

/**
 * The fixes a deploy recorded from a marker carried. A deploy placed on main (cut_at, after a placed live deploy
 * before it) carries the problems named by the commits in its range, after the previous deploy's cut and at or
 * before its own (commits.task_ids, every landing a problem had, by a run or by hand), and the run merges its code
 * holds, matched by sha. A deploy not placed on main is read by the history's rule over the workspace's merges.
 * `cuts` stands in for cut_at stamps not written yet (a dry repair); `read` the workspace's merges and line targets
 * when a caller read them once for many deploys.
 */
export async function carriesForMarker(ctx: any, row: Doc<"deploys">, now: number, cuts?: ReadonlyMap<string, number>, read?: { merges: DeployMerge[]; targets: Set<string> }): Promise<Doc<"deploys">["carries"]> {
  // Line fixes go out on the target a line deploys to (its [line.deploy] target). A marker for any other target (a web
  // build, a release, a second app) carries none of them.
  if (!(read?.targets ?? (await lineDeployTargets(ctx, row.workspace))).has(row.target)) return [];
  const projectId = row.project_id ? String(row.project_id) : null;
  // (A marker's deploy names no project: it ships the code, so it carries every fix in the workspace.)
  const all = (read?.merges ?? (await workspaceMerges(ctx, row.workspace, now))).map((m) => ({ ...m })).filter((m) => mergeInScope(m, projectId));
  const withCut = (d: Doc<"deploys">): DeployRow => ({ ...deployRowOf(d), cut_at: d.cut_at ?? cuts?.get(String(d._id)) ?? null });
  const self = withCut(row);
  if (self.cut_at == null && row.sha) self.cut_at = await mainAtOf(ctx, row.workspace, row.repository, row.sha);
  const from = self.cut_at != null && row.repository ? await previousCut(ctx, row, cuts) : null;
  const ranged = from != null;
  // Placed on main, its range's commits name every task's landing; run merges and changes add what a commit cannot say
  // (run, card, pull request, a change with no task).
  const merges = ranged ? all.filter((m) => !m.run_id.startsWith("landed:")) : all;
  // A merge near or after the cut is held by its commit's own place on main; a time a day or more before it needs no read.
  if (self.cut_at != null) {
    for (const m of merges) {
      if (m.at < self.cut_at - DAY) continue;
      const at = await mainAtOf(ctx, row.workspace, row.repository, m.sha);
      if (at != null) m.main_at = at;
    }
  }
  const deploys = (await workspaceDeploys(ctx, row.workspace)).filter(isLiveDeploy).map((d) => (String(d._id) === String(row._id) ? self : withCut(d)));
  const carries: Doc<"deploys">["carries"] = carriedBy(self, merges, deploys).map((c) => ({
    ...carriedIds(c),
    ...(runIdOf(c.run_id) ? { run_id: runIdOf(c.run_id) } : {}),
    ...(c.decision_id ? { decision_id: c.decision_id as Id<"session_decisions"> } : {}),
    ...(c.merge_sha ? { merge_sha: c.merge_sha } : {}),
    ...(c.merged_at ? { merged_at: c.merged_at } : {}),
    ...(c.pr_url ? { pr_url: c.pr_url } : {}),
    how: c.how,
  }));
  if (!ranged) return carries;
  const { commits } = await workspaceMain(ctx, row.workspace, row.repository!, { after: from, upTo: self.cut_at, order: "asc", rows: RANGE_COMMITS_MAX });
  // Each problem once, at its newest commit in the range whose own message names it. A commit's task_ids also take
  // the branch it was first pushed on, and a fix branch's push lists main commits it only contains; a landing known
  // only by its branch is a run merge, matched above by sha.
  const linked = new Map<string, Doc<"commits">[]>();
  for (const c of commits) for (const t of c.task_ids ?? []) linked.set(String(t), [...(linked.get(String(t)) ?? []), c]);
  const held = new Set(carries.flatMap((c) => (c.task_id ? [String(c.task_id)] : [])));
  for (const [taskId, linkedCommits] of linked) {
    if (held.has(taskId)) continue;
    const task: Doc<"tasks"> | null = await ctx.db.get(taskId as Id<"tasks">);
    if (!task?.short_id || task.workspace !== row.workspace || (projectId && String(task.project_id ?? "") !== projectId)) continue;
    const c = linkedCommits.filter((x) => extractTaskShortIds(x.message).includes(task.short_id.toLowerCase())).sort((x, y) => y.main_at! - x.main_at!)[0];
    if (!c) continue;
    carries.push({ task_id: task._id, merge_sha: c.sha, merged_at: c.main_at!, how: sameSha(c.sha, row.sha) ? "same commit" : "deployed after the merge" });
  }
  return carries.sort((a, b) => (a.merged_at ?? 0) - (b.merged_at ?? 0));
}

// ── runs a later deploy took live ────────────────────────────────────────────

/** How long after it stopped a run at Deploy is still completed by a deploy that carries its change. */
const STOPPED_RUN_WINDOW_MS = 14 * DAY;
/**
 * Commits of a live deploy's range whose runs it reads, newest first. A range is the commits since the target's
 * previous live deploy, normally a handful; a target's first placed deploy has no lower bound, and past this cap its
 * oldest commits are left out. The commit at the deploy's own sha is always read.
 */
const STOPPED_RUN_COMMITS_MAX = 500;

type StoppedRun = Pick<Doc<"workflow_runs">, "status" | "current_node_id" | "merge" | "node_statuses">;

type GraphShape = { nodes: Array<{ id: string; type: string; script?: string }>; edges: Array<{ from: string; to: string; condition?: string }> };

/**
 * Where the run would have gone had its Deploy wait seen the change live: the segment's Live and the exit right after
 * it. Null when the segment's wait is not `cast flow await-deploy`, or Live leads on to a station that never ran.
 */
export function liveExitOf(graph: GraphShape, prefix: string): { live: string; exit: string } | null {
  const wait = graph.nodes.find((n) => n.id === `${prefix}__wait`);
  if (!wait?.script?.includes("await-deploy")) return null;
  const live = graph.edges.find((e) => e.from === wait.id && (e.condition ?? "").trim() === "outcome = success")?.to;
  const liveNode = live ? graph.nodes.find((n) => n.id === live) : null;
  if (!live || !liveNode) return null;
  if (liveNode.type === "exit") return { live, exit: live };
  const next = graph.edges.filter((e) => e.from === live);
  const exit = next.length === 1 && !next[0].condition ? graph.nodes.find((n) => n.id === next[0].to) : null;
  return exit?.type === "exit" ? { live, exit: exit.id } : null;
}

/**
 * The run as its Deploy wait would have left it had it seen the change live: the wait completed with the live
 * deploys, the stop it ended at gone, the segment's Live and the exit after it completed.
 */
export function liveRunPatch(run: StoppedRun, prefix: string, to: { live: string; exit: string }, line: string, now: number): Pick<Doc<"workflow_runs">, "status" | "current_node_id" | "node_statuses"> {
  const wait = `${prefix}__wait`;
  const statuses = run.node_statuses
    .filter((n) => n.node_id !== run.current_node_id && n.node_id !== to.live && n.node_id !== to.exit)
    .map((n) => (n.node_id === wait ? { ...n, status: "completed" as const, outcome: "success", result_preview: line, completed_at: now } : n));
  const done = (node_id: string, result?: string) => ({ node_id, status: "completed" as const, outcome: "success", ...(result ? { result_preview: result } : {}), started_at: now, completed_at: now });
  // A run whose pull request was merged outside it never reached its Deploy wait: the wait is where it went live.
  if (!statuses.some((n) => n.node_id === wait)) statuses.push(done(wait, line));
  statuses.push(done(to.live, to.live === to.exit ? undefined : JSON.stringify({ exit: "live" })));
  if (to.exit !== to.live) statuses.push(done(to.exit));
  return { status: "completed", current_node_id: to.exit, node_statuses: statuses };
}

/**
 * A deploy went live: every run on its repository, in any workspace, that stopped at Deploy (failed, stuck or paused,
 * its change merged), or whose pull request was merged outside it (mergedOutside), and whose change is now live on
 * every target it touches that its owner can read is over at Live, as its wait would have ended had it seen this
 * deploy. Its task settles as a completed run's does, the
 * blocker its stop left on the task goes, and the session that heard it stop hears that it is over, once. A run that
 * stopped anywhere else, or whose change some target still lacks, stays as it is. Returns the runs completed.
 */
export async function completeLiveRuns(ctx: any, deployId: Id<"deploys">, now = Date.now()): Promise<Id<"workflow_runs">[]> {
  const d: Doc<"deploys"> | null = await ctx.db.get(deployId);
  if (!d || d.status !== "live" || !d.sha || !d.repository) return [];
  const done: Id<"workflow_runs">[] = [];
  for (const run of await runsMergedInto(ctx, d)) if (await completeRunIfLive(ctx, run, d.repository, d, now)) done.push(run._id);
  return done;
}

/**
 * Where a stopped run goes Live when its merge is live on every target it touches: held by `d` when a deploy is named
 * (else that deploy is not what took it live, and the one that does answers for it), by any live deploy when none is
 * (a merge recorded after its deploys already went out). The targets read are the ones the run's owner can read,
 * whichever workspace the run itself sits in (a run of another team on the repository). Null when it does not go Live.
 */
async function runLiveAt(ctx: any, run: Doc<"workflow_runs">, repository: string, d: Doc<"deploys"> | null, now: number) {
  if (run.updated_at < now - STOPPED_RUN_WINDOW_MS) return null;
  const stop = deployStopOf(run);
  // A run a person queued to resume is theirs to finish.
  if ((!stop && !mergedOutside(run)) || run.resume_queued) return null;
  const ownerReads = (w: string) => workspaceGrantsAccess(ctx, run.user_id, w);
  const commit = await commitBySha(ctx, `user:${run.user_id}`, repository, run.merge!.sha);
  if (!commit?.main_at) return null;
  if (d && !sameSha(d.sha, commit.sha)) {
    // The deploy's place is on its own workspace's main, so the commit's is read there too.
    const place = d.cut_at != null ? (await commitBySha(ctx, d.workspace, repository, commit.sha))?.main_at : null;
    if (place == null || place > d.cut_at!) return null;
  }
  const files = async (own: Doc<"commits"> | null) => (own ? await landingFiles(ctx, own) : null);
  const at = { sha: commit.sha, merged_at: null };
  const reach = await reachOf(ctx, ownerReads, repository, at, files);
  if (reach && reach.state !== "live") return null;
  // No reach is live once on main only when no target at all takes the change out: targets its owner cannot read
  // still decide, and say nothing, as the run's own wait keeps waiting when no target can answer (awaitDeploy).
  if (!reach && (await reachOf(ctx, async () => true, repository, at, files))) return null;
  const graph = await runWorkflowOf(ctx, run);
  const prefix = stop ?? (graph ? deployPrefixOf(graph as unknown as GraphShape) : null);
  const to = graph && prefix ? liveExitOf(graph as unknown as GraphShape, prefix) : null;
  if (!to) return null;
  const live = reach?.targets.filter((t) => t.state === "live" && t.deploy) ?? [];
  const line = live.length ? `Live: ${commit.sha.slice(0, 7)} on ${live.map((t) => `${t.target} ${t.deploy!.short_id}`).join(", ")}.` : `Live: ${commit.sha.slice(0, 7)} is on main, and no deploy target takes it out.`;
  return { stop, graph, prefix: prefix!, to, line };
}

/** Complete one stopped run at Live when its merge is live on every target it touches (runLiveAt). True when it completed the run. */
async function completeRunIfLive(ctx: any, run: Doc<"workflow_runs">, repository: string, d: Doc<"deploys"> | null, now: number): Promise<boolean> {
  const at = await runLiveAt(ctx, run, repository, d, now);
  if (!at) return false;
  const { stop, graph, prefix, to, line } = at;
  const patch = liveRunPatch(run, prefix, to, line, now);
  await ctx.db.patch(run._id, { ...patch, fail_reason: undefined, updated_at: now });
  const task = await taskStillOf(ctx, run);
  if (task) {
    // The stop marked the task blocked with its reason (settleRunTask); that reason no longer stands.
    await clearStopBlocker(ctx, task, run.fail_reason, now);
  }
  await settleRunWork(ctx, { ...run, ...patch }, "completed", undefined, now);
  const how = stop ? "It had stopped at Deploy; a later deploy took the change live." : `It had ended before its merge, and its pull request was merged outside it${run.merge!.by ? ` by ${run.merge!.by}` : ""}; deploys took the change live.`;
  await tellStoppedSession(ctx, run, task, graph?.label || graph?.name || "change", line, how, run.workspace ?? "");
  return true;
}

/** Drop the blocker a run's stop left on its task (settleRunTask), when the task still names that stop. */
async function clearStopBlocker(ctx: any, task: Doc<"tasks">, failReason: string | undefined, now: number): Promise<void> {
  if (!failReason || task.execution_concerns !== failReason) return;
  await patchTask(ctx, task, { execution_concerns: undefined, ...(task.execution_status === "blocked" ? { execution_status: undefined } : {}), updated_at: now });
}

// ── runs whose pull request someone else merged ──────────────────────────────

export { HANDED_EXIT };

type UnmergedRun = Pick<Doc<"workflow_runs">, "status" | "current_node_id" | "merge">;

/** A run that ended before its own merge: failed at a stop with no merge recorded, or handed to its role. */
export const endedBeforeMerge = (run: UnmergedRun): boolean =>
  !run.merge && (run.status === "failed" || (run.status === "completed" && run.current_node_id === HANDED_EXIT));

/** A run paused on a card before its own merge: merging its pull request elsewhere answers the card (recordOutsideMerge). */
export const pausedBeforeMerge = (run: Pick<Doc<"workflow_runs">, "status" | "merge" | "gate_decision_id">): boolean =>
  !run.merge && run.status === "paused" && !!run.gate_decision_id;

/** A run that ended before its own merge whose pull request was then merged outside it (recordOutsideMerge). */
export const mergedOutside = (run: UnmergedRun): boolean =>
  !!run.merge?.outside && (run.status === "failed" || (run.status === "completed" && run.current_node_id === HANDED_EXIT));

/** The Deploy segment a run's change goes live through: the change flow's own (`deploy`), else the first one it has. */
export function deployPrefixOf(graph: GraphShape): string | null {
  const waits = graph.nodes.filter((n) => n.id.endsWith("__wait") && n.script?.includes("await-deploy")).map((n) => n.id.slice(0, -"__wait".length));
  return waits.includes("deploy") ? "deploy" : waits[0] ?? null;
}

/** "Merged by someone else: #349 merged as fec4c95 by ashot; going live.", the last words only for a flow that deploys. */
export const outsideMergeWords = (pr: { number: number }, sha: string, by?: string, deploys = true) =>
  `Merged by someone else: #${pr.number} merged as ${sha.slice(0, 7)}${by ? ` by ${by}` : ""}${deploys ? "; going live" : ""}.`;

/** Who merged a pull request, as its merge's webhook event recorded the sender (githubWebhooks processPRClosedEvent). */
async function mergedByOf(ctx: any, pr: Doc<"pull_requests">): Promise<string | undefined> {
  const event: Doc<"external_events"> | null = await ctx.db.query("external_events").withIndex("by_dedupe_key", (q: any) => q.eq("dedupe_key", `pr_merged:${pr._id}`)).first();
  return event?.actor_login ?? undefined;
}

/** The run a merged pull request's merge is recorded on: the newest run on it, when it ended before its own merge. */
export async function outsideMergeRun(ctx: any, pr: Doc<"pull_requests">, now: number): Promise<Doc<"workflow_runs"> | null> {
  if (pr.state !== "merged" || !pr.merge_commit_sha) return null;
  const run: Doc<"workflow_runs"> | null = await runBehindPullRequest(ctx, pr.repository, pr.number);
  if (!run || run.resume_queued || run.updated_at < now - STOPPED_RUN_WINDOW_MS) return null;
  if (endedBeforeMerge(run)) return run;
  // A card already answered resumes its run, whose Merge station reads the merged pull request itself.
  if (!pausedBeforeMerge(run)) return null;
  const card = await ctx.db.get(run.gate_decision_id!);
  return card?.status === "pending" ? run : null;
}

/**
 * A pull request was merged: the newest run on it, when it ended before its own merge (a stop, or handed to its role),
 * records that merge as made outside it (merge.outside, and who merged it when GitHub said), reads "Merged by someone
 * else; going live" in place of its stop, drops the blocker its stop left on the task, and completes at Live at once
 * when deploys already carry the merge (else the deploy that does completes it, completeLiveRuns). A run still running
 * sees the merge itself (its Merge station reads a merged pull request), and a run that recorded a merge is left alone.
 * A run paused on a pending card (sd-5438: a person merged on GitHub instead of answering) has the card withdrawn with
 * these words, which fails the run at its gate, and then records the merge like a stopped one.
 */
export async function recordOutsideMerge(ctx: any, pr: Doc<"pull_requests">, named: string | undefined, now = Date.now()): Promise<Id<"workflow_runs"> | null> {
  let run = await outsideMergeRun(ctx, pr, now);
  if (!run || !pr.merge_commit_sha) return null;
  const by = named ?? (await mergedByOf(ctx, pr));
  const sha = pr.merge_commit_sha.toLowerCase();
  const merge = {
    sha, branch: pr.head_ref ?? "", into: pr.base_ref ?? "main", at: pr.merged_at ?? now,
    pr_url: `https://github.com/${pr.repository}/pull/${pr.number}`, outside: true, ...(by ? { by } : {}),
  };
  // A flow with no Deploy segment never goes live: its words say merged, and nothing waits on a deploy.
  const graph = await runWorkflowOf(ctx, run);
  const prefix = graph ? deployPrefixOf(graph as unknown as GraphShape) : null;
  const words = outsideMergeWords(pr, sha, by, !!(prefix && liveExitOf(graph as unknown as GraphShape, prefix)));
  if (pausedBeforeMerge(run)) {
    await withdrawWithCard(ctx, (await ctx.db.get(run.gate_decision_id!))!, words, now);
    run = (await ctx.db.get(run._id)) as Doc<"workflow_runs">;
  }
  await ctx.db.patch(run._id, { merge, ...(run.status === "failed" ? { fail_reason: words } : {}), updated_at: now });
  const task = await taskStillOf(ctx, run);
  if (task) await clearStopBlocker(ctx, task, run.fail_reason, now);
  const merged = { ...run, merge, ...(run.status === "failed" ? { fail_reason: words } : {}), updated_at: now } as Doc<"workflow_runs">;
  await completeRunIfLive(ctx, merged, pr.repository, null, now);
  // The run says no more of it where nothing waits on a deploy, so the work may be finished here.
  if (run.change_id) await settleWorkOf(ctx, run, now);
  return run._id;
}

/**
 * The failed runs (and the handed ones whose merge was made outside them) that merged a commit a live deploy carries:
 * the commit at its own sha, and when it is placed on main the commits after its target's previous live deploy and at
 * or before its cut, found by merge sha. In any workspace (a run of another team on the repository, or a personal
 * one): whether the change is live for the run is read with its owner's access (runLiveAt).
 */
async function runsMergedInto(ctx: any, d: Doc<"deploys">): Promise<Doc<"workflow_runs">[]> {
  // A run's merge.sha is the full sha its merge pushed; a deploy's own sha may be short, so each is read as a prefix.
  const shas = new Set<string>([d.sha!.toLowerCase()]);
  if (d.cut_at != null) {
    const from = await previousCut(ctx, d);
    const query = ctx.db
      .query("commits")
      .withIndex("by_repository_main", (q: any) => (from != null ? q.eq("repository", d.repository).gt("main_at", from) : q.eq("repository", d.repository)).lte("main_at", d.cut_at))
      .order("desc");
    // Anybody's rows of the repository, so read by size as well as by count.
    const range: Doc<"commits">[] = await rowsWithin(query, { rows: STOPPED_RUN_COMMITS_MAX, bytes: PAGE_BYTES });
    for (const c of range) shas.add(c.sha.toLowerCase());
  }
  const runs = new Map<string, Doc<"workflow_runs">>();
  for (const s of shas) {
    const rows: Doc<"workflow_runs">[] = await ctx.db
      .query("workflow_runs")
      .withIndex("by_merge_sha", (q: any) => q.gte("merge.sha", s).lt("merge.sha", `${s}~`))
      .take(20);
    for (const r of rows) if ((!r.pr || r.pr.repository === d.repository) && (deployStopOf(r) || mergedOutside(r))) runs.set(String(r._id), r);
  }
  return [...runs.values()];
}

/**
 * Tell the session that heard the run stop (the one its runner's end message reached, found by that send's client
 * id) that the run is over at Live, once. The run's subject, whose change it was, is the one retired when nothing is
 * left for it, never whichever session heard the stop: its daemon is asked (retireOnLive.retireSessionOnLive), and when
 * the subject is the one to tell, that judgment sends the tell, at once if it is kept, else once the ask's time is up
 * if it stays. A killed session is left alone, and a stop that reached nobody tells nobody.
 */
async function tellStoppedSession(ctx: any, run: Doc<"workflow_runs">, task: Doc<"tasks"> | null, flow: string, line: string, how: string, workspace: string): Promise<void> {
  const subject: Doc<"conversations"> | null = run.primary_conversation_id ? await ctx.db.get(run.primary_conversation_id) : null;
  const change: Doc<"code_changes"> | null = run.change_id ? await ctx.db.get(run.change_id) : null;
  const ref = task?.short_id ?? change?.short_id;
  const named = runSenderName(flow, ref).replace(/^the /, "The ");
  // The deploy's line opens with "Live:" itself: the end is said once.
  const content = `${named} is over: ${/^Live:/.test(line) ? line : `Live. ${line}`} ${how} Nothing more is waiting on this session for it.`;
  // From the run, as its runner's own messages are: its session when it has one, else the run by the name the runner
  // signs with (runSender.ts).
  const from = subject ? await distinctShortRef(ctx, subject) : "unknown";
  const tell = { content: formatSessionMessage(from, content, subject ? {} : { name: runSenderName(flow, ref) }), client_id: `run:${run._id}:live`, from_user_id: run.user_id };
  const told = await stopHeardBy(ctx, run, task, change);
  const subjectHeard = !!subject && !!told && String(told._id) === String(subject._id);
  // Retiring is behind the team's retire_on_live flag; off, the session that heard the stop is told, as before it.
  const retiring = !!subject && !subject.inbox_killed_at && (await workspaceKeyHasFeature(ctx, workspace, "retire_on_live"));
  // Judged in its own transaction: the judgment reads the subject's commits and edits, so a deploy completing many
  // runs would otherwise read them all in this one, past its limits, and complete none.
  if (retiring && subject) await ctx.scheduler.runAfter(0, internal.retireOnLive.retireSessionOnLive, { conversation: subject._id, workspace, ...(subjectHeard ? { tell } : {}) });
  if (!told || (subjectHeard && retiring)) return;
  // A send refused (a hosted session the run's owner does not own) leaves the run completed all the same.
  await enqueuePendingMessage(ctx, told, run.user_id, { content: tell.content, client_id: tell.client_id }).catch(() => {});
}

/** The live session that heard the run stop and has not yet heard it is over, or null. */
async function stopHeardBy(ctx: any, run: Doc<"workflow_runs">, task: Doc<"tasks"> | null, change: Doc<"code_changes"> | null): Promise<Doc<"conversations"> | null> {
  const candidates = [run.spawner_conversation_id, run.primary_conversation_id, change?.writer_conversation_id, change?.asked_by_conversation_id, task?.created_from_conversation, ...(task?.conversation_ids ?? []).slice(-5)];
  const ended = `run:${run._id}:end:`;
  for (const id of new Set(candidates.filter(Boolean).map(String))) {
    const told = await ctx.db.query("pending_messages").withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", id).gte("client_id", ended).lt("client_id", `${ended}~`)).first();
    if (!told) continue;
    const again = await ctx.db.query("pending_messages").withIndex("by_conversation_client_id", (q: any) => q.eq("conversation_id", id).eq("client_id", `run:${run._id}:live`)).first();
    const conversation = await ctx.db.get(id);
    return again || !conversation || conversation.inbox_killed_at ? null : conversation;
  }
  return null;
}

/** completeLiveRuns, after the write that took the deploy live (deploys.ts onDeployStatus). */
export const completeRunsOnLive = internalMutation({
  args: { deploy: v.id("deploys") },
  handler: async (ctx, args) => ({ completed: (await completeLiveRuns(ctx, args.deploy)).map(String) }),
});

/** recordOutsideMerge, after the webhook that saw the pull request merged (githubWebhooks processPRClosedEvent). */
export const recordOutsideMergeOnPr = internalMutation({
  args: { pr: v.id("pull_requests"), by: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const pr = await ctx.db.get(args.pr);
    return { run: pr ? String((await recordOutsideMerge(ctx, pr, args.by)) ?? "") || null : null };
  },
});

/**
 * The runs whose pull request was merged outside them before recordOutsideMerge existed (ct-102786's #349), healed as
 * the webhook would have, and the runs that recorded such a merge, or stopped at Deploy (deployStopOf), but did not
 * complete at Live though deploys carry it, and names who merged a run's recorded outside merge when the merge's event
 * says and the record does not. Idempotent: a run that completed at Live is never healed again. A dry run by
 * default; one page of runs of `status` (failed; completed: a Deploy stop whose runner lost the exit's stop; or paused on a card),
 * newest first, and with `auto` each page schedules the next until runs older than the window.
 *   packages/convex/run.sh deployCarries:healOutsideMerges '{"dry": false, "auto": true}'
 *   packages/convex/run.sh deployCarries:healOutsideMerges '{"dry": false, "auto": true, "status": "completed"}'
 *   packages/convex/run.sh deployCarries:healOutsideMerges '{"dry": false, "auto": true, "status": "paused"}'   (a run paused on its card)
 */
export const healOutsideMerges = internalMutation({
  args: { dry: v.optional(v.boolean()), auto: v.optional(v.boolean()), cursor: v.optional(v.union(v.string(), v.null())), status: v.optional(v.union(v.literal("failed"), v.literal("completed"), v.literal("paused"))) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const dry = args.dry !== false;
    const status = args.status ?? "failed";
    const res = await ctx.db.query("workflow_runs").withIndex("by_status", (q: any) => q.eq("status", status)).order("desc").paginate({ cursor: args.cursor ?? null, numItems: 200 });
    const healed: string[] = [];
    const named: string[] = [];
    for (const run of res.page as Doc<"workflow_runs">[]) {
      if (!run.pr || run.updated_at < now - STOPPED_RUN_WINDOW_MS) continue;
      // A merge recorded outside the run with nobody named (the heal before it read the merge's event): who merged it.
      if (run.merge?.outside && !run.merge.by) {
        const pr: Doc<"pull_requests"> | null = await ctx.db.query("pull_requests").withIndex("by_repository_number", (q: any) => q.eq("repository", run.pr!.repository).eq("number", run.pr!.number)).first();
        const by = pr ? await mergedByOf(ctx, pr) : undefined;
        if (by) {
          if (!dry) await ctx.db.patch(run._id, { merge: { ...run.merge, by } });
          named.push(String(run._id));
        }
      }
      // A merge recorded, or a Deploy stop, while its deploys could not be read as live: completed now if they carry it.
      if (mergedOutside(run) || deployStopOf(run)) {
        if (dry ? await runLiveAt(ctx, run, run.pr.repository, null, now) : await completeRunIfLive(ctx, run, run.pr.repository, null, now)) healed.push(String(run._id));
        continue;
      }
      if (!(status === "failed" ? endedBeforeMerge(run) : status === "paused" && pausedBeforeMerge(run))) continue;
      const pr: Doc<"pull_requests"> | null = await ctx.db.query("pull_requests").withIndex("by_repository_number", (q: any) => q.eq("repository", run.pr!.repository).eq("number", run.pr!.number)).first();
      if (!pr) continue;
      // The run a real pass records the merge on, which is the pull request's newest, not always the run this page read.
      const target = dry ? (await outsideMergeRun(ctx, pr, now))?._id : await recordOutsideMerge(ctx, pr, undefined, now);
      if (target && !healed.includes(String(target))) healed.push(String(target));
    }
    const oldest = (res.page as Doc<"workflow_runs">[]).at(-1)?.created_at ?? 0;
    const next = res.isDone || oldest < now - 2 * STOPPED_RUN_WINDOW_MS ? null : res.continueCursor;
    if (next && args.auto) await ctx.scheduler.runAfter(0, internal.deployCarries.healOutsideMerges, { dry: args.dry, auto: true, cursor: next, status });
    return { dry, read: res.page.length, healed, named, next };
  },
});
