// Deploy targets: CI on main per commit, main's order, and GitHub statuses as
// deploys (docs/architecture/deploys.md DP10, DP11). Written by the webhook drain
// (githubWebhooks.ts) and the backfill in deployTargets.ts.

import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { normalizeRepository } from "./lib/gitRefs";
import { deployNews, noteNews } from "./lib/githubNews";
import { resolveTeamForRepository } from "./githubWebhooks";
import { awaitsPlace, commitBySha, liveDeploysSince, mainCommitsAfter, targetDeploys } from "./deployTargetsState";
import { onDeployStatus, recordDeployMarker } from "./deploys";
import { deploysOfRun, DISPATCH_SKEW_MS, OPEN } from "./lib/deployRows";
import { deployRunSteps } from "./deploySendHold";
import { noRunnerNote } from "@codecast/shared/contracts/deploys";
import { cancelIfPaused, kickDispatch } from "./deployDispatch";
import { ciConclusionRed, commitCiState, decidingCi, runnerOrFallback, runnerRowOnMain, RUNNER_FALLBACK_MS, RUNNER_MIRROR_WORKFLOW, type CommitCiRun, type CommitCiState } from "@codecast/shared/contracts/deployTargets";

import { teamKey } from "./lib/repoTeam";
export { teamKey };

// ── CI on main, per commit ───────────────────────────────────────────────────

export type CommitCiInput = {
  repository: string;
  sha: string;
  name: string;
  kind: Doc<"commit_ci">["kind"];
  run_id?: string;
  /** Our own runner's rows only (`cast ci record`). */
  host?: string;
  run_kind?: "main" | "landing";
  /** A landing run's: whether it ran under its sha's own runner config. */
  same_config?: boolean;
  jobs?: NonNullable<Doc<"commit_ci">["jobs"]>;
  recorded_by?: Doc<"commit_ci">["recorded_by"];
  /** A workflow run's file (`.github/workflows/ci.yml`). */
  path?: string;
  status: string;
  conclusion?: string;
  url?: string;
  started_at: number;
};

/**
 * One workflow run or check suite on the default branch, as the commit's CI
 * row for that workflow or app: written once per run, updated as it moves,
 * and a rerun (a newer start) takes the row over. Returns false for a repository
 * no team's installation routes, "kept" when the stored run stands over this one.
 */
export async function recordCommitCi(ctx: any, row: CommitCiInput, teamId?: Id<"teams"> | null, opts: { backfill?: boolean } = {}): Promise<false | "written" | "kept"> {
  const repository = normalizeRepository(row.repository);
  const team = teamId ?? (await resolveTeamForRepository(ctx, repository));
  if (!team) return false;
  const sha = row.sha.toLowerCase();
  const now = Date.now();
  const rows: Doc<"commit_ci">[] = await ctx.db.query("commit_ci").withIndex("by_repository_sha", (q: any) => q.eq("repository", repository).eq("sha", sha)).take(50);
  // One team's rows never touch another's: a row is matched only in the team it is written for.
  // A runner keeps one row per kind of run: a landing candidate tested on a sha main already judged is a run of its own,
  // and must never replace the main run's verdict that deploys read (decidingRows).
  const same = rows.find((r) => r.workspace === teamKey(team) && r.name === row.name && r.kind === row.kind && (row.kind !== "runner" || (r.run_kind ?? "main") === (row.run_kind ?? "main")));
  const fields = {
    ...(row.run_id ? { run_id: row.run_id } : {}),
    ...(row.path ? { path: row.path } : {}),
    status: row.status,
    ...(row.conclusion ? { conclusion: row.conclusion } : {}),
    ...(row.url ? { url: row.url } : {}),
    ...(row.host ? { host: row.host } : {}),
    ...(row.run_kind ? { run_kind: row.run_kind } : {}),
    ...(row.same_config !== undefined ? { same_config: row.same_config } : {}),
    ...(row.jobs ? { jobs: row.jobs } : {}),
    ...(row.recorded_by ? { recorded_by: row.recorded_by } : {}),
    started_at: row.started_at,
    updated_at: now,
  };
  if (same) {
    // An older run's late delivery does not speak over a newer run of the same workflow.
    if (row.started_at < same.started_at) return "kept";
    if (same.status === "completed" && row.status !== "completed" && same.run_id === row.run_id) return "kept";
    // A runner's job logs the new verdict no longer names are dropped from storage with the row's old jobs.
    const kept = new Set((row.jobs ?? []).map((j) => j.log_storage_id).filter(Boolean));
    for (const j of same.jobs ?? []) if (j.log_storage_id && !kept.has(j.log_storage_id)) await ctx.storage.delete(j.log_storage_id);
    await ctx.db.patch(same._id, { ...fields, ...(row.conclusion ? {} : { conclusion: undefined }), ...(row.jobs ? {} : { jobs: undefined }) });
  } else {
    await ctx.db.insert("commit_ci", { workspace: teamKey(team), team_id: team, repository, sha, name: row.name, kind: row.kind, ...fields });
  }
  // A finished run a target decides on sends it now, and so does a run's first report (a new run, a rerun included) for
  // a target that starts at merge, whose commit goes out while its CI runs (a backfill's hundreds of old runs leave
  // that to the cron).
  if ((row.status === "completed" || !same || same.run_id !== row.run_id) && !opts.backfill) await kickAutoDeploy(ctx, repository, { ...row, workspace: teamKey(team) });
  return "written";
}

/** A workflow_run payload on its repository's default branch as a commit CI row, whatever its status. */
export function workflowRunCi(payload: any): CommitCiInput | null {
  const run = payload?.workflow_run;
  const repository = normalizeRepository(payload?.repository?.full_name);
  const defaultBranch = payload?.repository?.default_branch;
  if (!run?.head_sha || !repository || !defaultBranch || run.head_branch !== defaultBranch) return null;
  if (String(run.event ?? "").startsWith("pull_request")) return null;
  const headRepository = normalizeRepository(run.head_repository?.full_name);
  if (headRepository && headRepository !== repository) return null;
  const name = payload?.workflow?.name ?? run.name ?? run.path;
  if (!name) return null;
  const started = Date.parse(run.run_started_at ?? run.created_at ?? "");
  return {
    repository,
    sha: run.head_sha,
    name,
    kind: "workflow",
    ...(run.id != null ? { run_id: String(run.id) } : {}),
    ...(run.path ? { path: String(run.path) } : {}),
    status: String(run.status ?? "queued"),
    ...(run.conclusion ? { conclusion: String(run.conclusion) } : {}),
    ...(run.html_url ? { url: run.html_url } : {}),
    started_at: Number.isFinite(started) ? started : Date.now(),
  };
}

/** A check_suite payload from an app other than Actions (whose workflow runs speak for it) on the default branch. */
export function checkSuiteCi(payload: any): CommitCiInput | null {
  const suite = payload?.check_suite;
  const repository = normalizeRepository(payload?.repository?.full_name);
  const defaultBranch = payload?.repository?.default_branch;
  if (!suite?.head_sha || !repository || !defaultBranch || suite.head_branch !== defaultBranch) return null;
  const app = suite.app?.slug ?? suite.app?.name;
  if (!app || app === "github-actions") return null;
  // Apps that report by commit status instead (Railway, GitGuardian) leave a suite queued forever: it says nothing.
  if (suite.status === "queued" || suite.status === "requested") return null;
  const started = Date.parse(suite.created_at ?? suite.updated_at ?? "");
  return {
    repository,
    sha: suite.head_sha,
    name: suite.app?.name ?? app,
    kind: "suite",
    ...(suite.id != null ? { run_id: String(suite.id) } : {}),
    status: String(suite.status ?? "queued"),
    ...(suite.conclusion ? { conclusion: String(suite.conclusion) } : {}),
    started_at: Number.isFinite(started) ? started : Date.now(),
  };
}

/**
 * A commit's CI rows that decide a deploy, rollback or red-main reading for a target whose `ci_workflow` names
 * `deciding` (shared contracts `decidingCi`). A runner (`runner:<name>`) speaks through its main runs recorded in the
 * reading workspace alone, a passed landing run main took as its own among them (shared runnerRowOnMain), and never
 * any other landing candidate's run. A workflow file speaks through its own runs. With none,
 * every GitHub run and other app's suite on the commit speaks, and our runner's rows say nothing. GitHub's rows are
 * written only by its webhook and backfill, always in the repository's routed team, so they speak for the repository
 * wherever its targets are published.
 */
export async function deployCiRows(ctx: any, workspace: string, repository: string, sha: string, ciWorkflow?: string | null, now = Date.now()): Promise<Doc<"commit_ci">[]> {
  const rows: Doc<"commit_ci">[] = await ctx.db.query("commit_ci").withIndex("by_repository_sha", (q: any) => q.eq("repository", repository).eq("sha", sha.toLowerCase())).take(50);
  const deciding = rows.filter((r) => decidesOn(workspace, ciWorkflow, r));
  if (!isRunner(ciWorkflow)) return deciding;
  // A runner that has not judged the commit RUNNER_FALLBACK_MS after its push hands the decision to GitHub's CI.
  const github = rows.filter((r) => decidesOn(workspace, RUNNER_MIRROR_WORKFLOW, r));
  return runnerOrFallback(deciding, github, now, (r) => ({ name: r.name, status: r.status, conclusion: r.conclusion ?? null, at: r.started_at }));
}

const isRunner = (ciWorkflow: string | null | undefined) => {
  const deciding = decidingCi(ciWorkflow);
  return !!deciding && "runner" in deciding;
};

type CiRowKey = Pick<Doc<"commit_ci">, "workspace" | "kind" | "name" | "run_kind" | "path" | "status" | "conclusion" | "main_verdict_at">;

/** Whether a target's deciding CI reads this row: its runner's main runs in its own workspace, its workflow, or (none named) every GitHub run. */
function decidesOn(workspace: string, ciWorkflow: string | null | undefined, r: CiRowKey): boolean {
  const deciding = decidingCi(ciWorkflow);
  if (deciding && "runner" in deciding) return r.kind === "runner" && r.name === deciding.runner && r.workspace === workspace && runnerRowOnMain(r);
  if (deciding) return r.kind === "workflow" && r.path?.split("/").pop() === deciding.workflow;
  return r.kind !== "runner";
}

/**
 * Run a repository's auto-deploy check now (deployTargets.autoDeployTargets, for that repository alone) rather than
 * at the 10-minute cron, which stays as the backstop: when a run one of its auto targets decides on finishes (`ci`),
 * when main moves, when one of their deploys ends, and when the repository's production pause lifts. The check is one mutation, so a burst of kicks asks for at most
 * one deploy: the first asks, and every later one finds it open. A run no auto target reads kicks nothing.
 */
export async function kickAutoDeploy(ctx: any, repository: string, ci?: CiRowKey & { started_at?: number }): Promise<void> {
  const targets: Doc<"deploy_targets">[] = await ctx.db.query("deploy_targets").withIndex("by_repository_name", (q: any) => q.eq("repository", repository)).take(50);
  // A run still going decides nothing yet, except for a target that starts at merge.
  const auto = targets.filter((t) => t.policy === "auto" && !t.retired_at && (!ci || ci.status === "completed" || t.start === "merge"));
  if (auto.some((t) => !ci || decidesOn(t.workspace, t.ci_workflow, ci))) {
    await ctx.scheduler.runAfter(0, internal.deployTargets.autoDeployTargets, { repository });
    return;
  }
  // GitHub's run of the workflow our runner runs decides a runner target's commit the runner has not judged
  // RUNNER_FALLBACK_MS after the push (runnerOrFallback): check then, rather than at the next cron.
  if (ci && auto.some((t) => isRunner(t.ci_workflow) && decidesOn(t.workspace, RUNNER_MIRROR_WORKFLOW, ci))) {
    const wait = Math.max(0, (ci.started_at ?? 0) + RUNNER_FALLBACK_MS - Date.now());
    await ctx.scheduler.runAfter(wait, internal.deployTargets.autoDeployTargets, { repository });
  }
}

/** Each commit's CI in a workspace, read from the rows the target's deciding CI names (none: every GitHub run). */
export async function ciOf(ctx: any, workspace: string, repository: string, sha: string, ciWorkflow?: string | null): Promise<{ state: CommitCiState; url: string | null; runs: CommitCiRun[] }> {
  const rows = await deployCiRows(ctx, workspace, repository, sha, ciWorkflow);
  const runs = rows.map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion ?? null, url: r.url ?? null, at: r.started_at }));
  const state = commitCiState(runs);
  const red = runs.find((r) => r.status === "completed" && ciConclusionRed(r.conclusion));
  return { state, url: red?.url ?? runs.find((r) => r.url)?.url ?? null, runs };
}


// ── main's order ─────────────────────────────────────────────────────────────

/**
 * Where a push to the default branch goes in main's order: at the time it was pushed, and always after the commit it
 * was pushed onto (`before`), which settles two pushes of one second. When that commit has no place yet, its own push is
 * still on its way (one batch may be processed in either order), so this one goes at the end of its second and leaves room.
 */
export async function mainPlaceOf(ctx: any, workspace: string, repository: string, before: string | undefined, pushedAt: number): Promise<number> {
  if (!before) return pushedAt;
  const onto = await commitBySha(ctx, workspace, repository, before);
  return onto?.main_at != null ? Math.max(pushedAt, onto.main_at + 1) : Math.floor(pushedAt / 1000) * 1000 + 999;
}

/**
 * A push to the default branch orders its commits on main: each a millisecond
 * after the one before, from the push's time, each naming the push's head
 * (main_push), the commit its CI runs on. A commit already ordered keeps its
 * place (a redelivery, the same commit pushed again). A caller that orders one page of a push names its head, and
 * runs the automatic check itself once the whole push is in.
 */
export async function stampMainOrder(ctx: any, commitIds: Id<"commits">[], at: number, page?: { head: string }): Promise<number> {
  let stamped = 0;
  let repository: string | undefined;
  // One push's rows are one team's.
  let team: string | undefined;
  let last = 0;
  const shas: string[] = [];
  const head = page ? page.head : commitIds.length ? (await ctx.db.get(commitIds[commitIds.length - 1]))?.sha : undefined;
  for (const [i, id] of commitIds.entries()) {
    const c = await ctx.db.get(id);
    if (!c || c.main_at != null) continue;
    await ctx.db.patch(id, { main_at: at + i, ...(head ? { main_push: head } : {}) });
    stamped++;
    repository = c.repository;
    team = c.team_id ? String(c.team_id) : undefined;
    last = at + i;
    shas.push(c.sha);
  }
  // A deploy live by now may have taken these out already: one at a newer push heard first, or at one of these.
  // Whose deploys count is takeLateCommits' to say.
  const newer = repository && team && (await ctx.db.query("commits").withIndex("by_team_repository_main", (q: any) => q.eq("team_id", team).eq("repository", repository).gt("main_at", last)).first());
  if (repository && (newer || (await liveDeploysSince(ctx, repository, at)).some((d) => awaitsPlace(d, shas)))) {
    await ctx.scheduler.runAfter(0, internal.deploysBackfill.takeLateCommits, { repository, commits: commitIds });
  }
  // Main moved: a commit whose CI finished before its push was read goes now.
  if (repository && !page) await kickAutoDeploy(ctx, repository);
  return stamped;
}

// ── GitHub: a target that deploys on push (DP11) ─────────────────────────────

const STATUS_TO_DEPLOY: Record<string, "running" | "live" | "failed" | undefined> = {
  pending: "running",
  queued: "running",
  in_progress: "running",
  success: "live",
  failure: "failed",
  error: "failed",
};

/** A success status that says no deployment happened (Railway: "No deployment needed - watched paths not modified"). */
const SKIPPED_DEPLOY = /no deployment needed|watched paths not modified/i;

/**
 * A commit status (`status` webhook) or a deployment status on a repository's
 * default branch, as a deploy of every target whose reader names its context
 * or environment: pending is running, success is live, failure is failed. One
 * older than the last recorded changes nothing; one that records nothing (an
 * `inactive`, no target yet) does not count as the last. `arrived`: when it came.
 */
export async function recordGithubDeployStatus(
  ctx: any,
  e: { repository: string; sha: string; context: string; state: string; url?: string; at: number; on_default_branch: boolean; actor?: string; description?: string },
  arrived = Date.now(),
): Promise<string[]> {
  // Railway reports a deploy it skipped (no watched path changed) as a success: nothing went out, so it is cancelled.
  const skipped = e.state === "success" && SKIPPED_DEPLOY.test(e.description ?? "");
  const status = skipped ? "cancelled" : STATUS_TO_DEPLOY[e.state];
  if (!status || !e.on_default_branch) return [];
  const repository = normalizeRepository(e.repository);
  const rows: Doc<"deploy_targets">[] = (await ctx.db.query("deploy_targets").withIndex("by_repository_name", (q: any) => q.eq("repository", repository)).take(50))
    .filter((r: Doc<"deploy_targets">) => !r.retired_at && r.live.kind === "github-status" && r.live.context === e.context);
  if (!rows.length || (await noteNews(ctx, { about: deployNews(repository, e.sha, e.context), said_at: e.at }, arrived)).old) return [];
  const out: string[] = [];
  for (const t of rows) {
    const deploy = await recordDeployMarker(ctx, {
      workspace: t.workspace,
      ...(t.team_id ? { team_id: t.team_id } : {}),
      target: t.name,
      sha: e.sha.toLowerCase(),
      repository,
      source: `github: ${e.context}`,
      ...(e.url ? { url: e.url } : {}),
      status,
      // What GitHub says about a failure ("Deployment failed", "crashed"), as the deploy's note.
      ...((status === "failed" || skipped) && e.description ? { note: e.description } : {}),
      ...(e.actor ? { started_by: { kind: "source" as const, name: e.actor } } : {}),
      at: e.at,
    });
    if (deploy) out.push(deploy);
  }
  return out;
}

/** A `status` webhook payload as a deploy status, when it is on the default branch. */
export function statusEventOf(payload: any): Parameters<typeof recordGithubDeployStatus>[1] | null {
  const repository = payload?.repository?.full_name;
  const defaultBranch = payload?.repository?.default_branch;
  if (!repository || !payload?.sha || !payload?.context || !payload?.state) return null;
  const branches: string[] = (payload.branches ?? []).map((b: any) => b?.name).filter(Boolean);
  const at = Date.parse(payload.updated_at ?? payload.created_at ?? "");
  return {
    repository,
    sha: payload.sha,
    context: payload.context,
    state: payload.state,
    ...(payload.target_url ? { url: payload.target_url } : {}),
    ...(payload.description ? { description: String(payload.description).slice(0, 500) } : {}),
    at: Number.isFinite(at) ? at : Date.now(),
    // GitHub lists the branches whose head holds the commit (up to ten); a status on main's commit names main.
    on_default_branch: !!defaultBranch && branches.includes(defaultBranch),
  };
}

/** A `deployment_status` webhook payload as a deploy status: the deployment's environment is the context. */
export function deploymentStatusEventOf(payload: any): Parameters<typeof recordGithubDeployStatus>[1] | null {
  const repository = payload?.repository?.full_name;
  const dep = payload?.deployment;
  const st = payload?.deployment_status;
  if (!repository || !dep?.sha || !dep?.environment || !st?.state) return null;
  const at = Date.parse(st.updated_at ?? st.created_at ?? "");
  const ref = String(dep.ref ?? "");
  return {
    repository,
    sha: dep.sha,
    context: dep.environment,
    state: st.state,
    ...(st.log_url || st.target_url ? { url: st.log_url ?? st.target_url } : {}),
    ...(st.description ? { description: String(st.description).slice(0, 500) } : {}),
    at: Number.isFinite(at) ? at : Date.now(),
    on_default_branch: ref === payload?.repository?.default_branch || ref === dep.sha,
    ...(dep.creator?.login ? { actor: dep.creator.login } : {}),
  };
}

// ── GitHub: a target's deploy workflow (DP11) ────────────────────────────────

/** A workflow run's state as its deploy's: anything not yet finished is running. */
function runDeployStatus(status: string, conclusion: string | null | undefined): "running" | "live" | "failed" | "cancelled" {
  if (status !== "completed") return "running";
  if (conclusion === "success") return "live";
  if (conclusion === "cancelled" || conclusion === "skipped" || conclusion === "stale" || conclusion === "neutral") return "cancelled";
  return "failed";
}

export type WorkflowRunDeploy = {
  repository: string;
  /** The workflow file, as a target's `workflow` names it. */
  workflow: string;
  /** The run, as `actionsRunKey` reads it from `url`. */
  run: string;
  url: string;
  /** The commit the run is on (main's head when it was dispatched). */
  head_sha: string;
  /** A dispatched run's run-name hex words, any of which may be the commit its input said to ship. */
  named_shas: string[];
  /** The deploy a dispatched run's run-name names (`Cut signed CLI release dp-7302`): the deploy it sends. */
  named_deploy?: string;
  /** Started by codecast's GitHub app, as its sends are (deployDispatch.send), not by a person. */
  by_app: boolean;
  /** Started by a workflow_dispatch, as codecast sends a deploy (deployDispatch.send). */
  dispatched: boolean;
  /** When the run started, and when it last moved (its finish, once completed). */
  started_at: number;
  status: "running" | "live" | "failed" | "cancelled";
  conclusion?: string;
  name: string;
  actor?: string;
  at: number;
};

/** codecast's GitHub app's bot login (githubApp.ts names its slug the same way). */
const codecastAppBot = () => `${process.env.GITHUB_APP_SLUG || "codecast-sh"}[bot]`.toLowerCase();

/** Whether codecast's GitHub app started a run: its actor or triggering actor is the app's bot. */
export function byCodecastApp(run: { actor?: { login?: string } | null; triggering_actor?: { login?: string } | null }): boolean {
  return [run.actor?.login, run.triggering_actor?.login].some((l) => !!l && l.toLowerCase() === codecastAppBot());
}

/**
 * A workflow_run on the default branch as the deploy it carries. The commit it ships is the one its run name names
 * (a dispatch input: Union's `Deploy 604c31732f for Samvit`), else the commit it runs on (recordWorkflowRunDeploy).
 */
export function workflowRunDeploy(payload: any): WorkflowRunDeploy | null {
  const run = payload?.workflow_run;
  const repository = normalizeRepository(payload?.repository?.full_name);
  const defaultBranch = payload?.repository?.default_branch;
  if (!run?.id || !run.head_sha || !run.path || !repository || !defaultBranch || run.head_branch !== defaultBranch) return null;
  // A pull request from a fork's own main reports head_branch main too: it ships nothing (as workflowRunCi reads it).
  if (String(run.event ?? "").startsWith("pull_request")) return null;
  const headRepository = normalizeRepository(run.head_repository?.full_name);
  if (headRepository && headRepository !== repository) return null;
  const workflow = String(run.path).split("/").pop()!;
  const attempt = Number(run.run_attempt ?? 1);
  const base = String(run.html_url ?? `https://github.com/${payload.repository.full_name}/actions/runs/${run.id}`);
  const url = attempt > 1 ? `${base}/attempts/${attempt}` : base;
  // Only a dispatched run's title is its run-name (where an input can name the commit); a push run's is a commit subject.
  const dispatched = run.event === "workflow_dispatch" || run.event === "repository_dispatch";
  const title = dispatched ? [run.display_title, run.name].filter(Boolean).join(" ") : "";
  const named = (title.match(/\b[0-9a-f]{7,40}\b/gi) ?? []).filter((t) => /[a-f]/i.test(t) || t.length === 40);
  const namedDeploy = /\bdp-\d+\b/i.exec(title)?.[0].toLowerCase();
  const started = Date.parse(run.run_started_at ?? run.created_at ?? "");
  const moved = Date.parse(run.updated_at ?? "");
  const name = payload?.workflow?.name ?? run.name ?? workflow;
  return {
    repository,
    workflow,
    run: attempt > 1 ? `${run.id}/attempts/${attempt}` : String(run.id),
    url,
    head_sha: String(run.head_sha).toLowerCase(),
    named_shas: named.map((t) => t.toLowerCase()),
    ...(namedDeploy ? { named_deploy: namedDeploy } : {}),
    by_app: byCodecastApp(run),
    dispatched: run.event === "workflow_dispatch",
    status: runDeployStatus(String(run.status ?? "queued"), run.conclusion),
    ...(run.conclusion ? { conclusion: String(run.conclusion) } : {}),
    name: String(name),
    ...((run.triggering_actor?.login ?? run.actor?.login) ? { actor: String(run.triggering_actor?.login ?? run.actor?.login) } : {}),
    started_at: Number.isFinite(started) ? started : Date.now(),
    at: Number.isFinite(moved) ? moved : Number.isFinite(started) ? started : Date.now(),
  };
}

/**
 * The targets a run may be a deploy of: `cuts`, those it is a fallback cut of, or names a deploy of (the finalize a cut
 * started), which recordFallbackCut decides, and `own`, those whose deploy workflow it is. `sent`: the deploys whose own
 * send named the run, on a target that names no workflow (sentByRun).
 */
async function targetsOfRun(ctx: any, r: WorkflowRunDeploy): Promise<{ cuts: Doc<"deploy_targets">[]; own: Doc<"deploy_targets">[]; sent: Doc<"deploys">[] }> {
  const rows: Doc<"deploy_targets">[] = (await ctx.db.query("deploy_targets").withIndex("by_repository_name", (q: any) => q.eq("repository", r.repository)).take(50))
    .filter((t: Doc<"deploy_targets">) => !t.retired_at);
  const own = rows.filter((t) => t.workflow === r.workflow);
  return {
    cuts: rows.filter((x) => x.fallback_workflow && (x.fallback_workflow === r.workflow || (r.dispatched && r.named_deploy))),
    own,
    sent: await sentByRun(ctx, r, own),
  };
}

/**
 * The deploys a failed run ends that no target's workflow claims: a machine ran the target's command, which dispatched
 * the run and named it on the deploy (desktop's cut, dp-8070). Only a failure is read here: such a deploy goes live by
 * its target's live reader, whatever the run says. A rerun (attempt 2) speaks for a deploy still open, not for one an
 * earlier attempt closed; a send still running its command answers for its own run.
 */
async function sentByRun(ctx: any, r: WorkflowRunDeploy, own: Doc<"deploy_targets">[]): Promise<Doc<"deploys">[]> {
  if (r.status !== "failed") return [];
  const first = r.run.split("/")[0]!;
  const rows = [...(await deploysOfRun(ctx, r.run)), ...(first !== r.run ? (await deploysOfRun(ctx, first)).filter((d) => OPEN.has(d.status)) : [])];
  const out: Doc<"deploys">[] = [];
  for (const d of rows) {
    if (d.dispatch || !d.team_id || d.repository !== r.repository || (!OPEN.has(d.status) && d.status !== "failed")) continue;
    if (own.some((t) => t.workspace === d.workspace && t.name === d.target)) continue;
    if ((await deployRunSteps(ctx, d)).some((s) => s.id === "send" && s.status === "running")) continue;
    out.push(d);
  }
  return out;
}

/** End a deploy its own send's run failed (sentByRun). One already failed only learns that no runner took the run. */
async function failSentDeploy(ctx: any, d: Doc<"deploys">, r: WorkflowRunDeploy, noRunner: boolean): Promise<string> {
  const now = Date.now();
  const unrun = noRunner ? { no_runner: true } : {};
  if (OPEN.has(d.status)) {
    await ctx.db.patch(d._id, { status: "failed", finished_at: now, updated_at: now, note: failedRunNote(r, noRunner), ...unrun });
    await onDeployStatus(ctx, d._id);
  } else if (noRunner && !d.no_runner) await ctx.db.patch(d._id, { ...unrun, updated_at: now });
  return d.short_id;
}

/**
 * A workflow_run webhook as the deploy it carries. One that ended `failure` may never have reached a runner, which only
 * its jobs say, so they are read from GitHub first and the failure is recorded once, with its cause
 * (deployDispatch.recordFailedRun); the deploy stays running for those seconds. GitHub ends a run `failure` when its
 * job waited too long for a runner, though the job itself is `cancelled`. Every other run is recorded at once.
 */
export async function noteWorkflowRunDeploy(ctx: any, payload: any): Promise<string[]> {
  const r = workflowRunDeploy(payload);
  if (r?.conclusion === "failure") {
    const { cuts, own, sent } = await targetsOfRun(ctx, r);
    const team_id = [...cuts, ...own, ...sent].find((t) => t.team_id)?.team_id;
    if (team_id) {
      await ctx.scheduler.runAfter(0, internal.deployDispatch.recordFailedRun, { team_id, payload: { workflow_run: payload.workflow_run, repository: { full_name: payload.repository.full_name, default_branch: payload.repository.default_branch }, workflow: { name: payload.workflow?.name } } });
      return [];
    }
  }
  return await recordWorkflowRunDeploy(ctx, payload);
}

/** What a failed run's deploy says of it: how it ended, or that GitHub had no runner for it. */
const failedRunNote = (r: WorkflowRunDeploy, noRunner: boolean) =>
  noRunner ? noRunnerNote(r.name) : `${r.name} run ended ${r.conclusion ?? "failed"}.`;

/**
 * A run of a target's deploy workflow, recorded as that target's deploy: running when it starts, then how it ended.
 * `noRunner` says its jobs were read and no runner took any (deployDispatch.ts noRunnerTook).
 */
export async function recordWorkflowRunDeploy(ctx: any, payload: any, noRunner = false): Promise<string[]> {
  const r = workflowRunDeploy(payload);
  if (!r) return [];
  const { cuts, own: targets, sent } = await targetsOfRun(ctx, r);
  const out: string[] = [];
  for (const d of sent) out.push(await failSentDeploy(ctx, d, r, noRunner));
  for (const t of cuts) {
    const deploy = await recordFallbackCut(ctx, t, r, noRunner);
    if (deploy) out.push(deploy);
  }
  if (!targets.length) return out;
  // The commit the run name names, when main knows it (a stray hex word in a title is not a commit); else the run's own.
  // The named commit main knows, else the run-name's own word (a commit main never ingested still names what shipped).
  for (const t of targets) {
    let named: string | null = null;
    for (const w of r.named_shas) if (!named) named = (await commitBySha(ctx, t.workspace, r.repository, w))?.sha ?? null;
    const sha = named ?? r.named_shas[0] ?? r.head_sha;
    const deploy = await recordDeployMarker(ctx, {
      workspace: t.workspace,
      ...(t.team_id ? { team_id: t.team_id } : {}),
      target: t.name,
      sha,
      repository: r.repository,
      source: `github: ${r.name}`,
      url: r.url,
      workflow_run: r.run,
      ...(r.named_shas.length ? { sha_named: true as const } : {}),
      ...(r.dispatched ? { dispatched: true as const } : {}),
      status: r.status,
      ...(r.status === "failed" ? { note: failedRunNote(r, noRunner), ...(noRunner ? { no_runner: true as const } : {}) } : {}),
      ...(r.actor ? { started_by: { kind: "source" as const, name: r.actor } } : {}),
      started_at: r.started_at,
      at: r.status === "running" ? r.started_at : r.at,
    });
    if (deploy) out.push(deploy);
    // A run starting while production is paused stops before its rollout; a finished run frees the queue (DP18).
    if (r.status === "running" && deploy) await cancelIfPaused(ctx, deploy);
    if (r.status !== "running") await kickDispatch(ctx, t.workspace, t.name);
  }
  return out;
}

/**
 * A run of a target's fallback cut (DP13), or of the run the cut hands the release to (finalize), lands only on the
 * deploy codecast dispatched it for. The cut and its finalize name that deploy in their run-name (`Cut signed CLI
 * release dp-7302`); a cut whose run-name GitHub has not filled in yet lands by its send, as the queue sends one at a
 * time, and a cut that names another deploy, or none once named, records nothing (a cut by hand). Once the cut hands
 * off, the deploy follows finalize's run (`then`), and a late report of the cut says nothing. A run passing is not the
 * release going live, which the target's live reader says (latest.json): the deploy stays running and waits
 * (PUBLISH_WAIT_MS); a run failing fails it. Only the cut is cancelled for a pause: finalize publishes as it goes, and
 * a cancel mid-way could leave a tag with no release.
 */
async function recordFallbackCut(ctx: any, t: Doc<"deploy_targets">, r: WorkflowRunDeploy, noRunner: boolean): Promise<string | null> {
  const recent: Doc<"deploys">[] = await targetDeploys(ctx, t.workspace, t.name, 30);
  const own = recent.find((x) => x.workflow_run === r.run);
  const named = r.named_deploy ? recent.find((x) => x.short_id === r.named_deploy) : undefined;
  const cutOf = (x: Doc<"deploys">) => x.dispatch?.workflow === r.workflow;
  // A cut that names no deploy lands by its send only when codecast's app started it: one dispatched by hand is not it.
  const d = own ?? named ?? (r.dispatched && r.by_app && !r.named_deploy && r.workflow === t.fallback_workflow ? recent.find((x) =>
    x.status === "requested" && !x.workflow_run && cutOf(x) && x.dispatch!.state !== "queued"
    && r.started_at >= x.dispatch!.at - DISPATCH_SKEW_MS,
  ) : undefined);
  if (!d?.dispatch?.workflow || !OPEN.has(d.status) || (d.repository && d.repository !== r.repository)) return null;
  const cut = cutOf(d);
  if (cut && d.dispatch.then) return null;
  const now = Date.now();
  const { passed_at: _p, ...dispatch } = d.dispatch;
  const previousPass = d.workflow_run === r.run ? d.dispatch.passed_at : undefined;
  const passedAt = r.status === "live" ? previousPass ?? now : undefined;
  const patch: Partial<Doc<"deploys">> = {
    url: r.url,
    workflow_run: r.run,
    dispatch: { ...dispatch, ...(cut ? {} : { then: r.workflow }), ...(passedAt ? { passed_at: passedAt } : {}) },
    updated_at: now,
  };
  if (r.status === "running") patch.status = "running";
  else if (r.status === "live") {
    patch.status = "running";
    patch.note = `${r.name} passed: live once ${t.name}'s release is published`;
    // Finalize has published. Check the manifest now so the next send needn't wait for the five-minute poll.
    // A duplicate completion keeps the original passed_at and needs no second read.
    if (!cut && t.live.kind === "json" && !previousPass) {
      await ctx.scheduler.runAfter(0, internal.deployTargets.pollLiveReaders, { workspace: t.workspace });
    }
  } else Object.assign(patch, { status: r.status, finished_at: now, note: r.status === "failed" ? failedRunNote(r, noRunner) : `${r.name} run ended ${r.conclusion ?? r.status}.`, ...(r.status === "failed" && noRunner ? { no_runner: true } : {}) });
  await ctx.db.patch(d._id, patch);
  if (patch.status !== d.status) await onDeployStatus(ctx, d._id);
  if (cut && r.status === "running") await cancelIfPaused(ctx, d.short_id);
  if (r.status !== "running") await kickDispatch(ctx, t.workspace, t.name);
  return d.short_id;
}

/**
 * The waiting commits with the CI that speaks for each. GitHub runs CI once per push, on its head, over the push's
 * whole diff, so a commit the push carried under a later head has no run of its own and would hold its target forever
 * (cli and mobile waited an hour on 2026-12-11, ct-108874). Such a commit takes its push's run, and a by-sha send goes
 * at that head (`send`), the tree the run tested. Only the push that delivered it speaks: a later push's run tests only
 * that push's diff (greenCommitHolding, ct-107558). A commit with a run of its own keeps it. One whose push's head has
 * no verdict yet still goes at that head, the commit CI will run.
 */
export async function deliveredCi<C extends { sha: string; ci: CommitCiState }>(ctx: any, t: Doc<"deploy_targets">, waiting: C[]): Promise<Array<C & { send?: string }>> {
  const out: Array<C & { send?: string }> = [];
  for (const c of waiting) {
    const head = c.ci === "none" ? (await commitBySha(ctx, t.workspace, t.repository, c.sha))?.main_push : undefined;
    if (!head || head === c.sha) { out.push(c); continue; }
    const ci = (await ciOf(ctx, t.workspace, t.repository, head, t.ci_workflow)).state;
    out.push(ci === "none" ? { ...c, send: head } : { ...c, ci, send: head });
  }
  return out;
}

/**
 * What a target that starts at merge sends: the newest waiting commit whose deciding CI is running or passed, or has not
 * started, so a release never waits for the pool to pick its commit up (dp-7775 sat 10 minutes on 2026-12-21,
 * ct-112573); the send waits for the verdict and stops on red. "none" also covers a run that ended saying nothing
 * (cancelled, infra): such a commit is not sent, since no verdict may come.
 */
export async function mergePick<C extends { sha: string; ci: CommitCiState; send?: string }>(ctx: any, t: Doc<"deploy_targets">, waiting: C[]): Promise<C | undefined> {
  for (const c of waiting) {
    if (c.ci === "running" || c.ci === "passed") return c;
    if (c.ci === "none" && !(await ciOf(ctx, t.workspace, t.repository, c.send ?? c.sha, t.ci_workflow)).runs.length) return c;
  }
  return undefined;
}

/** How many of main's newest commits greenCommitHolding reads, newest first. */
const STAND_IN_SCAN = 50;

/**
 * The newest main commit after the oldest waiting one whose deciding CI passed, for a target that a runner decides,
 * whether or not it touches the target's paths. A runner tests the whole tree at the commit, so its pass vouches for
 * every waiting commit the tree holds: cli held a failed deploy's commit for hours on 2026-12-15 while main commits
 * after it, between red waiting ones, went green (ct-112399). GitHub's workflows (no `ci_workflow`, or a named workflow) run only the jobs the push's own diff reaches: a
 * docs-only push goes green without running the app's tests, so its pass vouches for nothing waiting, and the target
 * holds for a person (ct-107558).
 */
export async function greenCommitHolding(ctx: any, t: Doc<"deploy_targets">, oldestWaiting: string | undefined): Promise<{ sha: string; at: number } | undefined> {
  const deciding = decidingCi(t.ci_workflow);
  if (!oldestWaiting || !deciding || !("runner" in deciding)) return undefined;
  const after = await mainCommitsAfter(ctx, t.workspace, t.repository, oldestWaiting);
  for (const c of after.commits.slice(-STAND_IN_SCAN).reverse()) {
    if ((await ciOf(ctx, t.workspace, t.repository, c.sha, t.ci_workflow)).state === "passed") return { sha: c.sha, at: c.main_at ?? c.timestamp };
  }
  return undefined;
}
