// Codecast's own deploy queue (docs/architecture/deploys.md DP18): a target whose deploys run as a GitHub Actions
// workflow (`workflow = "deploy.yml"`) is sent by dispatching that workflow through codecast's GitHub app with an
// exact sha, so no publishing machine is needed. A deploy waits in the queue until nothing of its target is running
// or waiting on GitHub: a workflow's concurrency group keeps only its newest pending run, so a second dispatch would
// drop the one waiting (a rollback).

import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { targetDeploys, targetRows } from "./deployTargetsState";
import { activePauseOf } from "./deployPause";
import { reachedRollout } from "@codecast/shared/contracts/deployPause";
import { noRunnerTook } from "@codecast/shared/contracts/deploys";
import { byCodecastApp, recordWorkflowRunDeploy } from "./deployTargetsCi";
import { sameSha } from "./deployCarries";
import { OPEN } from "./lib/deployRows";
import { deployRunSteps, stopRunOfClosed } from "./deploySendHold";
import { sendersOf } from "./deploySenders";
import { closeCut } from "./lib/deployFinalize";
import { pauseMayCancel } from "@codecast/shared/contracts/lineDeploy";
import { onDeployStatus } from "./deploys";
import { getInstallationToken } from "./lib/githubAppToken";

const GITHUB_API = "https://api.github.com";
const MINUTE = 60_000;
/** A send that never came back (the action died) frees the queue after this. */
const SENDING_STALE_MS = 5 * MINUTE;
/** A dispatch GitHub took but never started a run for fails after this. */
const SENT_STALE_MS = 15 * MINUTE;
/** A deploy that has heard nothing from GitHub this long is read from GitHub itself: its webhook may be lost. */
const QUIET_MS = 5 * MINUTE;
/**
 * How long a fallback cut's deploy waits for its release once the run it follows passed (DP13): for the finalize the
 * cut starts, then for latest.json to name it. Finalize waits up to 90 minutes for CI on its commit.
 */
export const PUBLISH_WAIT_MS = 3 * 60 * MINUTE;
/** GitHub's run states that hold the workflow's concurrency group. */
const GOING = ["queued", "in_progress", "waiting", "requested", "pending"] as const;

/** Whether a target's deploys go through codecast's GitHub app: it names its workflow. */
export function sendsThroughGithub(t: Pick<Doc<"deploy_targets">, "workflow">): boolean {
  return !!t.workflow;
}

/** The workflow a deploy dispatches: its own, when its machine's send fell back to GitHub (DP13), else its target's. */
export function dispatchWorkflowOf(d: Pick<Doc<"deploys">, "dispatch">, t: Pick<Doc<"deploy_targets">, "workflow"> | undefined): string | undefined {
  return d.dispatch?.workflow ?? t?.workflow;
}

/** Run the queue of one target soon (after a request, a run finishing, a pause lifting). */
export async function kickDispatch(ctx: any, workspace: string, target: string): Promise<void> {
  await ctx.scheduler.runAfter(0, internal.deployDispatch.next, { workspace, target });
}

/**
 * The next deploy of a target to send, claimed as sending, or why none goes now: one is going out (a run, or a send
 * GitHub has not named a run for yet), the queue is empty, or production is paused (only the rollback that paused it
 * goes through a pause).
 */
export async function nextCore(ctx: any, workspace: string, target: string, now = Date.now()): Promise<{ sending?: string; waiting?: string }> {
  const deploys: Doc<"deploys">[] = await targetDeploys(ctx, workspace, target, 60);
  for (const d of deploys) {
    if (d.status !== "requested" || !d.dispatch || d.dispatch.state === "queued") continue;
    if (d.dispatch.state === "sending" && now - d.dispatch.at > SENDING_STALE_MS) {
      await ctx.db.patch(d._id, { dispatch: { ...d.dispatch, state: "queued", at: now }, updated_at: now });
      d.dispatch = { ...d.dispatch, state: "queued" };
    } else if (d.dispatch.state === "sent" && !d.workflow_run && now - d.dispatch.at > SENT_STALE_MS) {
      await ctx.db.patch(d._id, { status: "failed", note: `GitHub took the dispatch but started no run in ${SENT_STALE_MS / MINUTE} minutes`, finished_at: now, updated_at: now });
      d.status = "failed";
    }
  }
  const going = deploys.find((d) => d.status === "running" || (d.status === "requested" && d.dispatch && d.dispatch.state !== "queued"));
  if (going) return { waiting: `${going.short_id} is going out` };
  const queued = deploys.filter((d) => d.status === "requested" && d.dispatch?.state === "queued").sort((a, b) => a.created_at - b.created_at);
  if (!queued.length) return {};
  const pause = queued[0].repository ? await activePauseOf(ctx, workspace, queued[0].repository) : null;
  const next = pause ? queued.find((d) => d.action === "rollback" && pause.rollback === d.short_id) : queued[0];
  if (!next) return { waiting: "production is paused" };
  await ctx.db.patch(next._id, { dispatch: { ...next.dispatch!, state: "sending", at: now }, updated_at: now });
  await ctx.scheduler.runAfter(0, internal.deployDispatch.send, { deploy: next._id });
  return { sending: next.short_id };
}

export const next = internalMutation({
  args: { workspace: v.string(), target: v.string() },
  handler: async (ctx, args) => nextCore(ctx, args.workspace, args.target),
});

/**
 * Every GitHub-sent target's queue, run on a schedule: the backstop for a webhook that never came. A deploy that has
 * heard nothing from GitHub for QUIET_MS (running, or sent with no run named) is read from GitHub (readRun), so a lost
 * completion webhook never holds the queue.
 */
export async function sweepCore(ctx: any, now = Date.now()): Promise<{ targets: number; read: string[] }> {
  const rows: Doc<"deploy_targets">[] = (await ctx.db.query("deploy_targets").take(500)).filter((t: Doc<"deploy_targets">) => !t.retired_at && (sendsThroughGithub(t) || !!t.fallback_workflow));
  const read: string[] = [];
  for (const t of rows) {
    for (const d of await targetDeploys(ctx, t.workspace, t.name, 30)) {
      const quiet = now - d.updated_at > QUIET_MS;
      // A fallback deploy whose run passed waits for what that run starts, or its live reader: nothing left to read.
      const runGoing = d.status === "running" && !!d.workflow_run && !d.dispatch?.passed_at;
      if (d.status === "running" && d.dispatch?.passed_at && now - d.dispatch.passed_at > PUBLISH_WAIT_MS) {
        await ctx.db.patch(d._id, { status: "failed", note: `The release was never published: nothing went live in ${PUBLISH_WAIT_MS / (60 * MINUTE)}h after its run passed`, finished_at: now, updated_at: now });
        await onDeployStatus(ctx, d._id);
        continue;
      }
      const sentUnnamed = d.status === "requested" && d.dispatch?.state === "sent" && !d.workflow_run;
      if (quiet && (runGoing || sentUnnamed) && d.repository && d.team_id) {
        await ctx.scheduler.runAfter(0, internal.deployDispatch.readRun, { deploy: d._id });
        read.push(d.short_id);
      }
    }
    await nextCore(ctx, t.workspace, t.name, now);
  }
  return { targets: rows.length, read };
}

export const sweep = internalMutation({ args: {}, handler: async (ctx) => sweepCore(ctx) });

/**
 * The pause that stops this deploy from going out now, if any: any pause on its repository, unless the deploy is the
 * rollback that paused it.
 */
async function pauseStopping(ctx: any, d: Doc<"deploys">): Promise<Doc<"deploy_pauses"> | null> {
  const pause = d.repository ? await activePauseOf(ctx, d.workspace, d.repository) : null;
  return pause && pause.rollback !== d.short_id ? pause : null;
}

/** The standing pause over a deploy whose target a machine runs (GitHub targets are cancelled on GitHub, DP18). */
export async function pauseOfMachineTarget(ctx: any, d: Doc<"deploys">): Promise<Doc<"deploy_pauses"> | null> {
  if (!d.repository) return null;
  const t = (await targetRows(ctx, d.workspace, d.repository)).find((r: Doc<"deploy_targets">) => r.name === d.target);
  if (!t || sendsThroughGithub(t) || (!t.device_id && !sendersOf(t).length)) return null;
  return await activePauseOf(ctx, d.workspace, d.repository);
}

/**
 * Whether a run ships the commit of the rollback a pause waits on, while that rollback is still open: it is the
 * rollback going out under another deploy's name, so the pause never cancels it.
 */
async function shipsOpenRollback(ctx: any, rollback: string | undefined, d: Doc<"deploys">): Promise<boolean> {
  if (!rollback || !d.sha) return false;
  const rb: Doc<"deploys"> | null = await ctx.db.query("deploys").withIndex("by_short_id", (q: any) => q.eq("short_id", rollback)).first();
  return !!rb && OPEN.has(rb.status) && sameSha(rb.sha, d.sha);
}

/**
 * The last word before GitHub is asked to dispatch: a pause that came while the deploy was claimed cancels it, as
 * codecast's cancel, and nothing is sent.
 */
export async function mayDispatchCore(ctx: any, deployId: Id<"deploys">): Promise<boolean> {
  const d: Doc<"deploys"> | null = await ctx.db.get(deployId);
  if (!d || d.status !== "requested" || d.dispatch?.state !== "sending") return false;
  const pause = await pauseStopping(ctx, d);
  if (!pause) return true;
  const now = Date.now();
  await ctx.db.patch(d._id, { status: "cancelled", cancel: { by: pause.by.name, at: now, why: `production paused: ${pause.reason}` }, finished_at: now, updated_at: now });
  return false;
}

export const mayDispatch = internalMutation({ args: { deploy: v.id("deploys") }, handler: async (ctx, args) => mayDispatchCore(ctx, args.deploy) });

/**
 * A run that starts while production is paused (one sent before the pause, whose run GitHub named after it) is
 * cancelled before its rollout, as the pause's own cancel. Called as each run's webhook lands on its deploy.
 */
export async function cancelIfPaused(ctx: any, deployShortId: string): Promise<boolean> {
  const d: Doc<"deploys"> | null = await ctx.db.query("deploys").withIndex("by_short_id", (q: any) => q.eq("short_id", deployShortId)).first();
  if (!d || d.status !== "running" || !d.workflow_run || d.cancel) return false;
  const pause = await pauseStopping(ctx, d);
  if (!pause || (await shipsOpenRollback(ctx, pause.rollback, d))) return false;
  await ctx.scheduler.runAfter(0, internal.deployDispatch.cancelRun, { deploy: d._id, by: pause.by.name, why: `production paused: ${pause.reason}` });
  return true;
}

/** What sending one deploy needs, while it is still claimed as sending. */
export const sendJob = internalQuery({
  args: { deploy: v.id("deploys") },
  handler: async (ctx, args): Promise<{ repository: string; team_id: Id<"teams">; workflow: string; inputs: Record<string, string> } | null> => {
    const d = await ctx.db.get(args.deploy);
    if (!d || d.status !== "requested" || d.dispatch?.state !== "sending" || !d.repository || !d.team_id) return null;
    const t = (await targetRows(ctx, d.workspace, d.repository)).find((r: Doc<"deploy_targets">) => r.name === d.target);
    const workflow = dispatchWorkflowOf(d, t);
    if (!workflow) return null;
    return { repository: d.repository, team_id: d.team_id, workflow, inputs: d.dispatch.inputs ?? {} };
  },
});

/** How a send ended: GitHub took it, a run of the workflow is already going (back in the queue), or it failed. */
export const settle = internalMutation({
  args: { deploy: v.id("deploys"), outcome: v.union(v.literal("sent"), v.literal("busy"), v.literal("failed")), note: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const d = await ctx.db.get(args.deploy);
    if (!d || d.status !== "requested" || d.dispatch?.state !== "sending") return;
    const now = Date.now();
    if (args.outcome === "failed") {
      await ctx.db.patch(d._id, { status: "failed", note: (args.note ?? "The dispatch failed").slice(0, 1500), finished_at: now, updated_at: now });
      return;
    }
    await ctx.db.patch(d._id, { dispatch: { ...d.dispatch, state: args.outcome === "sent" ? "sent" : "queued", at: now }, updated_at: now });
  },
});

async function gh(token: string, path: string, init?: RequestInit): Promise<Response> {
  return await fetch(`${GITHUB_API}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(init?.body ? { "Content-Type": "application/json" } : {}) },
  });
}

export async function installationToken(ctx: any, repository: string, teamId: Id<"teams">): Promise<{ token: string; permissions?: Record<string, string> } | null> {
  const installation: any = await ctx.runQuery(internal.githubApp.getInstallationForRepoInTeam, { repository, team_id: teamId });
  if (!installation?.installation_id) return null;
  return await getInstallationToken(ctx, { installation_id: installation.installation_id });
}

/**
 * Dispatch one claimed deploy: only when GitHub has no run of the workflow going or waiting, on the default branch,
 * with the deploy's inputs (its exact sha). The run's webhook then names the deploy (deployTargetsCi.recordWorkflowRunDeploy).
 */
export const send = internalAction({
  args: { deploy: v.id("deploys") },
  handler: async (ctx, args): Promise<string> => {
    const job: { repository: string; team_id: Id<"teams">; workflow: string; inputs: Record<string, string> } | null = await ctx.runQuery(internal.deployDispatch.sendJob, { deploy: args.deploy });
    if (!job) return "nothing to send";
    const settle = (outcome: "sent" | "busy" | "failed", note?: string) => ctx.runMutation(internal.deployDispatch.settle, { deploy: args.deploy, outcome, ...(note ? { note } : {}) });
    try {
      const auth = await installationToken(ctx, job.repository, job.team_id);
      if (!auth) { await settle("failed", `No installation of codecast's GitHub app covers ${job.repository}`); return "no installation"; }
      if (auth.permissions && auth.permissions.actions !== "write") { await settle("failed", `Codecast's GitHub app cannot dispatch workflows on ${job.repository}: its installation needs actions: write`); return "no actions: write"; }
      const wf = encodeURIComponent(job.workflow);
      for (const status of GOING) {
        const res = await gh(auth.token, `/repos/${job.repository}/actions/workflows/${wf}/runs?status=${status}&per_page=1`);
        if (!res.ok) throw new Error(`GitHub answered ${res.status} listing ${job.workflow}'s runs`);
        if (((await res.json()) as any)?.total_count > 0) { await settle("busy"); return `a run is ${status}`; }
      }
      const repo = await gh(auth.token, `/repos/${job.repository}`);
      const branch = repo.ok ? ((await repo.json()) as any)?.default_branch ?? "main" : "main";
      // A pause may have come since the claim: read it again, last, before anything leaves.
      if (!(await ctx.runMutation(internal.deployDispatch.mayDispatch, { deploy: args.deploy }))) return "paused";
      const res = await gh(auth.token, `/repos/${job.repository}/actions/workflows/${wf}/dispatches`, { method: "POST", body: JSON.stringify({ ref: branch, inputs: job.inputs }) });
      if (res.status !== 204) { await settle("failed", `GitHub refused the dispatch of ${job.workflow} (${res.status}): ${(await res.text()).slice(0, 500)}`); return "refused"; }
      await settle("sent");
      return "sent";
    } catch (err) {
      // A blip is retried by the next sweep: the claim goes back to the queue.
      console.error(`deploy dispatch of ${args.deploy} failed:`, err instanceof Error ? err.message : err);
      await settle("busy");
      return "retry";
    }
  },
});

// ── a codecast cancel (DP18) ─────────────────────────────────────────────────

/**
 * Stop what a pause catches going out: a deploy still in the queue is cancelled at once, and a run that has not
 * reached rollout is cancelled on GitHub. Each carries codecast's cancel, the only cancel that counts as a pause.
 * On a target a machine runs, a deploy with no Send or Roll out running and its Roll out not begun is closed as
 * cancelled, which stops its line-deploy run (stopRunOfClosed; pauseMayCancel): the same line as GitHub's "not yet at
 * rollout". One sending or rolling out is left to end, and a rollback queued behind it waits for it (waits_for).
 * `keep` is the rollback that paused.
 */
export async function cancelForPause(ctx: any, workspace: string, repository: string, by: string, why: string, keep?: string): Promise<string[]> {
  const now = Date.now();
  const out: string[] = [];
  const targets = await targetRows(ctx, workspace, repository);
  for (const t of targets.filter((x) => !sendsThroughGithub(x) && (x.device_id || sendersOf(x).length))) {
    for (const d of await targetDeploys(ctx, workspace, t.name, 30)) {
      // A send that fell back to GitHub (DP13) is cancelled there, below.
      if (d.short_id === keep || d.action === "rollback" || d.dispatch || (d.repository && d.repository !== repository)) continue;
      if (!pauseMayCancel({ status: d.status, entered: d.entered, steps: await deployRunSteps(ctx, d) })) continue;
      if (d.finalize_deploy && await closeCut(ctx, d, now)) continue;
      const closed = { status: "cancelled" as const, cancel: { by, at: now, why }, finished_at: now, updated_at: now };
      // The Mac is waiting inside Send while the Linux job is still queued.
      // A pause that cancels that job cancels the release, without a failure issue.
      if (d.finalize_parent) {
        const cut = await ctx.db.get(d.finalize_parent);
        if (cut?.finalize_deploy === d.short_id && OPEN.has(cut.status)) {
          if (cut.short_id === keep || await closeCut(ctx, cut, now)) continue;
          await ctx.db.patch(cut._id, closed);
          await stopRunOfClosed(ctx, { ...cut, ...closed }, now);
          out.push(cut.short_id, d.short_id);
          continue;
        }
      }
      await ctx.db.patch(d._id, closed);
      await stopRunOfClosed(ctx, { ...d, ...closed }, now);
      out.push(d.short_id);
    }
  }
  for (const t of targets.filter((x) => sendsThroughGithub(x) || x.fallback_workflow)) {
    for (const d of await targetDeploys(ctx, workspace, t.name, 30)) {
      if (d.short_id === keep || (!sendsThroughGithub(t) && !d.dispatch)) continue;
      // A fallback cut is cancelled only while it builds: the finalize it starts publishes as it goes (recordFallbackCut).
      if (d.dispatch?.workflow && (d.dispatch.then || d.dispatch.passed_at) && d.status === "running") continue;
      const cancel = { by, at: now, why };
      if (d.status === "requested" && d.dispatch?.state === "queued") {
        await ctx.db.patch(d._id, { status: "cancelled", cancel, finished_at: now, updated_at: now });
        out.push(d.short_id);
      } else if (d.status === "running" && d.workflow_run && !d.cancel && !(await shipsOpenRollback(ctx, keep, d))) {
        await ctx.scheduler.runAfter(0, internal.deployDispatch.cancelRun, { deploy: d._id, by, why });
        out.push(d.short_id);
      }
    }
  }
  return out;
}

export const cancelJob = internalQuery({
  args: { deploy: v.id("deploys") },
  handler: async (ctx, args): Promise<{ repository: string; team_id: Id<"teams">; run: string } | null> => {
    const d = await ctx.db.get(args.deploy);
    if (!d || d.status !== "running" || !d.workflow_run || !d.repository || !d.team_id) return null;
    return { repository: d.repository, team_id: d.team_id, run: d.workflow_run.split("/")[0] };
  },
});

export const markCancelled = internalMutation({
  args: { deploy: v.id("deploys"), by: v.string(), why: v.string() },
  handler: async (ctx, args) => {
    const d = await ctx.db.get(args.deploy);
    if (d && !d.cancel) await ctx.db.patch(d._id, { cancel: { by: args.by, at: Date.now(), why: args.why }, updated_at: Date.now() });
  },
});

/** Cancel a deploy's run on GitHub unless it has reached rollout, which a cancel no longer stops cleanly. */
export const cancelRun = internalAction({
  args: { deploy: v.id("deploys"), by: v.string(), why: v.string() },
  handler: async (ctx, args): Promise<string> => {
    const job: { repository: string; team_id: Id<"teams">; run: string } | null = await ctx.runQuery(internal.deployDispatch.cancelJob, { deploy: args.deploy });
    if (!job) return "nothing to cancel";
    const auth = await installationToken(ctx, job.repository, job.team_id);
    if (!auth) return "no installation";
    const jobs = await gh(auth.token, `/repos/${job.repository}/actions/runs/${job.run}/jobs?per_page=100`);
    if (!jobs.ok) return `GitHub answered ${jobs.status} listing the run's jobs`;
    if (reachedRollout(((await jobs.json()) as any)?.jobs ?? [])) return "reached rollout";
    const res = await gh(auth.token, `/repos/${job.repository}/actions/runs/${job.run}/cancel`, { method: "POST" });
    if (res.status !== 202) return `GitHub refused the cancel (${res.status})`;
    await ctx.runMutation(internal.deployDispatch.markCancelled, { deploy: args.deploy, by: args.by, why: args.why });
    return "cancelled";
  },
});

// ── reading a run from GitHub when its webhook is lost (DP18) ────────────────

/** A fallback cut's run-name names its deploy, not a commit (it builds main's head): its run is found by that name. */
type ReadJob = { repository: string; team_id: Id<"teams">; workflow: string; run: string | null; sha: string | null; deploy: string | null; since: number };

export const readJob = internalQuery({
  args: { deploy: v.id("deploys") },
  handler: async (ctx, args): Promise<ReadJob | null> => {
    const d = await ctx.db.get(args.deploy);
    if (!d || !d.repository || !d.team_id || (d.status !== "running" && d.status !== "requested")) return null;
    const t = (await targetRows(ctx, d.workspace, d.repository)).find((r: Doc<"deploy_targets">) => r.name === d.target);
    const workflow = dispatchWorkflowOf(d, t);
    if (!workflow) return null;
    return { repository: d.repository, team_id: d.team_id, workflow, run: d.workflow_run ?? null, sha: d.sha ?? null, deploy: d.dispatch?.workflow ? d.short_id : null, since: d.dispatch?.at ?? d.created_at };
  },
});

/** A run GitHub reported to a reader, recorded as the deploy it carries; `no_runner` when its jobs say no runner took any. */
export const recordRun = internalMutation({
  args: { payload: v.any(), no_runner: v.optional(v.boolean()) },
  handler: async (ctx, args) => recordWorkflowRunDeploy(ctx, args.payload, args.no_runner),
});

/** Read whether no runner took a failed run (noRunnerTook), from the jobs of the attempt that ended; null when GitHub does not say. */
async function readNoRunner(token: string, repository: string, run: any): Promise<boolean | null> {
  try {
    const res = await gh(token, `/repos/${repository}/actions/runs/${run.id}/attempts/${run.run_attempt ?? 1}/jobs?per_page=100`);
    return res.ok ? noRunnerTook(await res.json()) : null;
  } catch {
    return null;
  }
}

/** How many times a failed run's jobs are asked for, and the wait between: GitHub can end the run before it ends its jobs. */
const JOBS_TRIES = 3;
const JOBS_RETRY_MS = 15_000;

/**
 * Record a run that ended `failure` (deployTargetsCi.noteWorkflowRunDeploy) once its jobs say whether a runner took it.
 * When GitHub will not say, it is recorded as a run that ran, which holds its commit. If this action dies, the sweep
 * reads the deploy's run (readRun).
 */
export const recordFailedRun = internalAction({
  args: { team_id: v.id("teams"), payload: v.any(), tried: v.optional(v.number()) },
  handler: async (ctx, args): Promise<string> => {
    const repository = String(args.payload.repository.full_name);
    const tried = (args.tried ?? 0) + 1;
    const auth = await installationToken(ctx, repository, args.team_id).catch(() => null);
    const noRunner = auth ? await readNoRunner(auth.token, repository, args.payload.workflow_run) : null;
    if (noRunner === null && tried < JOBS_TRIES) {
      await ctx.scheduler.runAfter(JOBS_RETRY_MS, internal.deployDispatch.recordFailedRun, { ...args, tried });
      return "asked again";
    }
    await ctx.runMutation(internal.deployDispatch.recordRun, { payload: args.payload, ...(noRunner ? { no_runner: true } : {}) });
    return noRunner ? "no runner" : noRunner === null ? "jobs unread" : "ran";
  },
});

/**
 * Read a quiet deploy's run from GitHub: the run it names, or for a dispatch GitHub never named, the dispatched run
 * whose run-name carries its sha. What GitHub says is recorded as the webhook would have recorded it.
 */
export const readRun = internalAction({
  args: { deploy: v.id("deploys") },
  handler: async (ctx, args): Promise<string> => {
    const job: ReadJob | null = await ctx.runQuery(internal.deployDispatch.readJob, { deploy: args.deploy });
    if (!job) return "nothing to read";
    const auth = await installationToken(ctx, job.repository, job.team_id);
    if (!auth) return "no installation";
    let run: any = null;
    if (job.run) {
      const [id, attempt] = job.run.split("/attempts/");
      const res = await gh(auth.token, `/repos/${job.repository}/actions/runs/${id}${attempt ? `/attempts/${attempt}` : ""}`);
      if (!res.ok) return `GitHub answered ${res.status} reading run ${job.run}`;
      run = await res.json();
    } else if (job.sha || job.deploy) {
      const res = await gh(auth.token, `/repos/${job.repository}/actions/workflows/${encodeURIComponent(job.workflow)}/runs?event=workflow_dispatch&per_page=20`);
      if (!res.ok) return `GitHub answered ${res.status} listing ${job.workflow}'s runs`;
      const runs: any[] = ((await res.json()) as any)?.workflow_runs ?? [];
      const after = (r: any) => Date.parse(r.created_at) >= job.since - MINUTE;
      const title = (r: any) => String(r.display_title ?? r.name ?? "");
      // A run naming the deploy is its own; one naming no deploy is the oldest codecast's app dispatched since the send
      // (newest first), never one dispatched by hand.
      run = (job.deploy
        ? runs.find((r) => new RegExp(`\\b${job.deploy}\\b`, "i").test(title(r))) ?? runs.filter((r) => after(r) && byCodecastApp(r) && !/\bdp-\d+\b/i.test(title(r))).at(-1)
        : runs.find((r) => title(r).includes(job.sha!) && after(r))) ?? null;
      if (!run) return "no run names it yet";
    }
    if (!run) return "nothing to read";
    const repo = await gh(auth.token, `/repos/${job.repository}`);
    const branch = repo.ok ? ((await repo.json()) as any)?.default_branch ?? "main" : "main";
    const noRunner = run.conclusion === "failure" && (await readNoRunner(auth.token, job.repository, run));
    await ctx.runMutation(internal.deployDispatch.recordRun, { payload: { workflow_run: run, repository: { full_name: job.repository, default_branch: branch }, workflow: { name: run.name } }, ...(noRunner ? { no_runner: true } : {}) });
    return `${run.status}${run.conclusion ? ` ${run.conclusion}` : ""}`;
  },
});
