// A repository's deploy targets and what waits on each (docs/architecture/deploys.md
// DP10 to DP14).
//
//  - publish: the checkout's declared targets (contracts/deployTargets), from
//    the machine that holds it (`cast line deploy targets --publish`, and every
//    line profile publish).
//  - CI on main: every workflow run and check suite on the default branch, per
//    commit (recordCommitCi, from the webhook drain), and its backfill.
//  - main's order: commits.main_at, stamped from each push to the default
//    branch (stampMainOrder) and backfilled from GitHub.
//  - live: what runs on each target is its newest live deploy. A deploy is
//    recorded by its path (deploy.sh, a ship pass, a codecast run), by GitHub
//    for a target that deploys on push (a commit status on main), or by the
//    target's json reader, polled (pollLiveReaders).
//  - view: per target its live deploy, what is going out, its recent deploys
//    and the commits on main after its live sha that touch its paths, each with
//    the session that wrote it, its tasks and its CI, grouped by session.
//  - request: deploy a target from codecast (main's head, an earlier deploy's
//    sha, or the target's rollback), run on the publishing machine by the
//    line-deploy graph.

import { v } from "convex/values";
import { action, internalAction, internalMutation, internalQuery, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { requireUserOrToken } from "./lib/auth";
import { requireTeamMembership } from "./lib/access";
import { parseWorkspaceKey, workspaceGrantsAccess } from "./lib/accessKeys";
import { normalizeRepository } from "./lib/gitRefs";
import { deployWorkspaceFor, findDeployTeam } from "./changesDeploy";
import { resolveTeamForRepository } from "./githubWebhooks";
import { LIVE_READER_SOURCE, recordDeployMarker } from "./deploys";
import { lineDeployTargets } from "./deployCarries";
import {
  DEPLOY_TARGET_NAME_RE,
  canRedeploySha,
  commitRowFiles,
  commitTouchesTarget,
  isLiveVersionBump,
  MAX_DEPLOY_DEADLINE_MS,
  readJsonLive,
  type DeployLiveReader,
} from "@codecast/shared/contracts/deployTargets";
import { liveDeployOf } from "@codecast/shared/contracts/deploys";
import { checkSuiteCi, ciOf, deliveredCi, greenCommitHolding, mergePick, recordCommitCi, recordGithubDeployStatus, teamKey, workflowRunCi } from "./deployTargetsCi";
import { COMMITS_MAX, commitBySha, deployCommitsOf, mainAtOf, mainCommitsAfter, repositoryArg, targetDeploys, targetRows, targetState, upsertMainCommits } from "./deployTargetsState";
import { requestTargetDeployCore } from "./deployTargetRequest";
import { lastTriedDeploy, targetSending } from "./deploySendHold";
export { requestTargetDeployCore };
import { noteAutoHeld } from "./deployBehind";
import { activePauseOf, mayLift, pauseHolderOf, pauseViewOf } from "./deployPause";
import type { DeployPauseView } from "@codecast/shared/contracts/deployPause";
import { liveReaderUrlRefusal } from "./lib/liveReaderUrl";
import { guardedFetch, RefusedHostError } from "./lib/guardedFetch";
import { getInstallationToken } from "./lib/githubAppToken";


const liveReaderValidator = v.union(
  v.object({ kind: v.literal("marker") }),
  v.object({ kind: v.literal("github-status"), context: v.string() }),
  v.object({ kind: v.literal("json"), url: v.string(), sha_field: v.string(), version_field: v.optional(v.string()) }),
);

const targetValidator = v.object({
  name: v.string(),
  command: v.optional(v.string()),
  runs: v.union(v.literal("here"), v.literal("push")),
  live: liveReaderValidator,
  rollback: v.optional(v.string()),
  policy: v.union(v.literal("press"), v.literal("release"), v.literal("auto")),
  paths: v.array(v.string()),
  unless: v.optional(v.array(v.string())),
  ship_stage: v.optional(v.union(v.literal("before_push"), v.literal("after_push"), v.literal("press"))),
  workflow: v.optional(v.string()),
  rollback_inputs: v.optional(v.record(v.string(), v.string())),
  ci_workflow: v.optional(v.string()),
  machine: v.optional(v.string()),
  standby: v.optional(v.array(v.string())),
  fallback_workflow: v.optional(v.string()),
  deadline: v.optional(v.number()),
  start: v.optional(v.literal("merge")),
});

// Where a published target runs, and which machines take a send it cannot.
import { placeStandby, placeTarget, reportingDevice, sendersOf } from "./deploySenders";
import { teamFor } from "./lib/repoTeam";
export { teamFor };

// ── publish ──────────────────────────────────────────────────────────────────

/** A checkout's declared targets: each upserted by name, and a target it no longer declares retired. */
export const publish = mutation({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    targets: v.array(targetValidator),
    device_id: v.optional(v.string()),
    root: v.optional(v.string()),
    head_sha: v.optional(v.string()),
    head_at: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    const repository = repositoryArg(args.repository);
    const teamId = await teamFor(ctx, userId, repository, args.team_id);
    const workspace = teamKey(teamId);
    const now = Date.now();
    const existing: Doc<"deploy_targets">[] = await ctx.db
      .query("deploy_targets")
      .withIndex("by_workspace_repository", (q) => q.eq("workspace", workspace).eq("repository", repository))
      .take(200);
    // The newest commit's targets stand: a publish from an older one (or one that names no commit, once one did) is refused.
    const newest = existing.filter((r) => !r.retired_at && r.head_at !== undefined).sort((a, b) => b.head_at! - a.head_at!)[0];
    if (newest && (args.head_at === undefined || args.head_at < newest.head_at!) && args.head_sha !== newest.head_sha) {
      return { team_id: teamId, repository, targets: [], refused: `the published targets are from a newer commit (${String(newest.head_sha ?? "").slice(0, 10)})` };
    }
    // deploy.toml has no shared tables. Keep Codecast's release machines in one place, even for
    // publishers on older CLIs. Only targets published together with the same pin share the list.
    const mobile = repository === "codecast-sh/codecast" ? args.targets.find(t => t.name === "mobile") : undefined;
    const declared = new Set<string>();
    const out: Array<{ name: string; changed: boolean }> = [];
    for (const t of args.targets) {
      const name = t.name.trim().toLowerCase();
      if (!DEPLOY_TARGET_NAME_RE.test(name)) throw new Error(`"${t.name}" is not a target name`);
      if (declared.has(name)) throw new Error(`target ${name} is declared twice`);
      declared.add(name);
      if (t.workflow && args.targets.some((o) => o !== t && o.workflow === t.workflow)) throw new Error(`target ${name}: workflow ${t.workflow} is named by another target; a run of it is one deploy of one target`);
      if (t.fallback_workflow && args.targets.some((o) => o.workflow === t.fallback_workflow || (o !== t && o.fallback_workflow === t.fallback_workflow))) throw new Error(`target ${name}: fallback_workflow ${t.fallback_workflow} is named by another target; a run of it is one deploy of one target`);
      const readerRefusal = t.live.kind === "json" ? liveReaderUrlRefusal(t.live.url) : null;
      if (readerRefusal) throw new Error(`target ${name}: ${readerRefusal}`);
      if (t.deadline !== undefined && !(t.deadline > 0 && t.deadline <= MAX_DEPLOY_DEADLINE_MS)) throw new Error(`target ${name}: deadline ${t.deadline} ms is not between 0 and 24h`);
      const row = existing.find((r) => r.name === name);
      const from = { device_id: args.device_id, root: args.root };
      const placed: ReturnType<typeof placeTarget> = t.runs === "here" ? placeTarget(t.machine, row, from) : from;
      const linux = (name === "desktop" || name === "cli-finalize") && mobile?.machine && mobile.machine === t.machine;
      const standby = t.standby ?? (linux ? mobile?.standby : undefined);
      const fields = {
        command: t.command,
        runs: t.runs,
        live: t.live,
        rollback: t.rollback,
        policy: t.policy,
        paths: t.paths,
        unless: t.unless,
        ship_stage: t.ship_stage,
        workflow: t.workflow,
        rollback_inputs: t.rollback_inputs,
        ci_workflow: t.ci_workflow,
        machine: placed.machine,
        device_id: placed.device_id,
        root: placed.root,
        standby: t.runs === "here" ? placeStandby(standby, row?.standby, from, placed) : undefined,
        // A publish without the key (an older cast reads past it) keeps it; `fallback_workflow = ""` clears it.
        fallback_workflow: t.runs !== "here" ? undefined : t.fallback_workflow === undefined ? row?.fallback_workflow : t.fallback_workflow || undefined,
        deadline: t.deadline,
        start: t.start,
      };
      if (row) {
        const changed = JSON.stringify(Object.entries(fields).map(([k, val]) => [k, (row as any)[k]])) !== JSON.stringify(Object.entries(fields).map(([k, val]) => [k, val])) || !!row.retired_at;
        // A changed reader reads afresh.
        const readerChanged = JSON.stringify(row.live) !== JSON.stringify(t.live);
        // A send runs on the target's machine as its publisher, and only the machine's owner can send it commands: a target
        // left on another person's machine keeps that person as its publisher.
        const publisher = placed.kept && row.publisher_user_id ? row.publisher_user_id : userId;
        await ctx.db.patch(row._id, { ...fields, head_sha: args.head_sha, head_at: args.head_at, publisher_user_id: publisher, retired_at: undefined, published_at: now, updated_at: now, ...(readerChanged ? { last_read: undefined } : {}), ...(t.policy === "auto" && t.runs === "here" ? {} : { auto_held: undefined }) });
        out.push({ name, changed });
      } else {
        await ctx.db.insert("deploy_targets", { workspace, team_id: teamId, repository, name, ...fields, head_sha: args.head_sha, head_at: args.head_at, publisher_user_id: userId, published_at: now, updated_at: now });
        out.push({ name, changed: true });
      }
    }
    for (const row of existing) if (!declared.has(row.name) && !row.retired_at) await ctx.db.patch(row._id, { retired_at: now, updated_at: now });
    if (args.targets.some((t) => t.live.kind === "json")) await ctx.scheduler.runAfter(0, internal.deployTargets.pollLiveReaders, { workspace });
    return { team_id: teamId, repository, targets: out };
  },
});

/** A repository's CI per commit, for shas a reader names (newest first as given). */
export const ciForCommits = query({
  args: { api_token: v.optional(v.string()), team_id: v.id("teams"), repository: v.string(), shas: v.array(v.string()) },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    if (!(await workspaceGrantsAccess(ctx, userId, teamKey(args.team_id)))) return [];
    const repository = repositoryArg(args.repository);
    const out = [];
    for (const sha of args.shas.slice(0, 100)) {
      const ci = await ciOf(ctx, teamKey(args.team_id), repository, sha);
      out.push({ sha, state: ci.state, url: ci.url, runs: ci.runs });
    }
    return out;
  },
});

/**
 * Every deploy target of a workspace (a team's, or a person's own): live, going out, history and the waiting queue
 * grouped by session (DP12). Names a team, a workspace, or only a repository (its team's).
 */
export const view = query({
  args: { api_token: v.optional(v.string()), team_id: v.optional(v.id("teams")), workspace: v.optional(v.string()), repository: v.optional(v.string()), target: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    if (args.team_id && args.workspace) throw new Error("Name a team or a workspace, not both");
    if (!args.team_id && !args.workspace && !args.repository) throw new Error("Name a team, a workspace or a repository");
    // A repository none of the caller's teams works on has no targets they can see; a
    // flow's deploy wait polls this, so an empty answer lets it pass instead of retrying a throw.
    const named = args.workspace ? null : args.team_id ?? (await findDeployTeam(ctx, userId, repositoryArg(args.repository!)));
    const workspace = args.workspace ?? (named ? teamKey(named) : null);
    if (!workspace || !(await workspaceGrantsAccess(ctx, userId, workspace))) return { targets: [] };
    const ws = parseWorkspaceKey(workspace);
    const teamId = ws?.type === "team" ? ws.teamId : null;
    const rows = (await targetRows(ctx, workspace, args.repository ? repositoryArg(args.repository) : undefined)).filter((r) => !args.target || r.name === args.target);
    // A personal workspace has no pause controls: pausing is a team's.
    const holder = teamId ? await pauseHolderOf(ctx, userId, teamId) : null;
    const targets = [];
    for (const t of rows) targets.push(await targetState(ctx, t, userId, !!holder));
    // Production's controls, once per repository (DP17): its standing pause and whether the viewer may pause, lift
    // and roll back.
    const productions: Array<{ repository: string; pause: DeployPauseView | null; can_pause: boolean; can_lift: boolean }> = [];
    for (const repository of new Set(rows.map((t) => t.repository))) {
      const p = await activePauseOf(ctx, workspace, repository);
      productions.push({ repository, pause: p ? await pauseViewOf(ctx, p) : null, can_pause: !!holder, can_lift: !!p && !!holder && mayLift(p, holder) });
    }
    return { team_id: teamId, targets, productions };
  },
});

/** A team's recent `cast ship checkout` passes, newest first. */
export const shipPasses = query({
  args: { api_token: v.optional(v.string()), team_id: v.id("teams"), limit: v.optional(v.number()) },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    const workspace = teamKey(args.team_id);
    if (!(await workspaceGrantsAccess(ctx, userId, workspace))) return [];
    return await ctx.db.query("ship_passes").withIndex("by_workspace_finished", (q) => q.eq("workspace", workspace)).order("desc").take(Math.min(args.limit ?? 20, 100));
  },
});

// ── what a deploy carried, from main's order ─────────────────────────────────

/**
 * A live deploy's range on main: its sha's place in main's order (cut_at, what
 * a merge is held against), its previous sha (the deploy before it on the
 * target, when it did not say) and the commits between, touching the target's
 * paths. Called once a deploy goes live, and with `again` when a push heard late was placed in its range: the commits
 * are read anew, and those its marker listed that main's order does not show stay.
 */
export async function fillDeployRange(ctx: any, deployId: Id<"deploys">, again = false): Promise<void> {
  const d: Doc<"deploys"> | null = await ctx.db.get(deployId);
  if (!d || d.status !== "live" || !d.sha) return;
  const patch: Partial<Doc<"deploys">> = {};
  if (!d.repository) {
    // A source's marker names its environment, not a repository (Union's errors source posts `production`): the
    // repository is the one whose published target has that name in the workspace, when exactly one does.
    const repos = [...new Set((await targetRows(ctx, d.workspace)).filter((r) => r.name === d.target).map((r) => r.repository))];
    if (repos.length !== 1) return;
    d.repository = patch.repository = repos[0];
  }
  if (d.cut_at == null) {
    const cut = await mainAtOf(ctx, d.repository, d.sha);
    if (cut != null) patch.cut_at = cut;
  }
  let previous = d.previous_sha ?? null;
  // The version live before it: that release's own version bump, committed after its cut, is not among its commits.
  let previousVersion: string | undefined;
  if (again || !previous || !d.commits?.length) {
    // The live deploys created just before this one, however far back it is.
    const earlier: Doc<"deploys">[] = await ctx.db
      .query("deploys")
      .withIndex("by_workspace_target_created", (q: any) => q.eq("workspace", d.workspace).eq("target", d.target).lte("created_at", d.created_at))
      .order("desc")
      .take(30);
    // The deploy that went live last before it.
    const before = liveDeployOf(earlier.filter((x) => x._id !== d._id && x.sha && (x.live_at ?? x.created_at) <= (d.live_at ?? d.created_at)), { repository: d.repository });
    if (!previous && before?.sha && before.sha !== d.sha) previous = patch.previous_sha = before.sha;
    if (before?.sha === previous) previousVersion = before?.version;
  }
  if ((again || !d.commits?.length) && previous) {
    const t = (await targetRows(ctx, d.workspace, d.repository)).find((r) => r.name === d.target);
    const range = await mainCommitsAfter(ctx, d.repository!, previous, d.sha);
    if (range.known) {
      const commits = await deployCommitsOf(ctx, range.commits
        .filter((c) => commitTouchesTarget(t ?? { paths: [] }, commitRowFiles(c)) && !(t && isLiveVersionBump(t, { subject: c.message, files: commitRowFiles(c) }, previousVersion)))
        .reverse()
        .slice(0, COMMITS_MAX));
      const read = new Set(commits.map((c) => c.sha));
      if (commits.length) patch.commits = [...commits, ...(d.commits ?? []).filter((c) => !read.has(c.sha))].slice(0, COMMITS_MAX);
    }
  }
  if (Object.keys(patch).length) await ctx.db.patch(deployId, { ...patch, updated_at: Date.now() });
}

// ── deploying a target from codecast (DP13) ──────────────────────────────────

export const request = mutation({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    target: v.string(),
    repository: v.optional(v.string()),
    action: v.optional(v.union(v.literal("deploy"), v.literal("redeploy"), v.literal("rollback"))),
    of: v.optional(v.string()),
    /** A deploy's commit to make live (a commit on the default branch); default main's head. */
    sha: v.optional(v.string()),
    here: v.optional(v.boolean()),
    client_key: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    if (!args.team_id && !args.repository) throw new Error("Name a team or a repository");
    const team_id = args.team_id ?? (await teamFor(ctx, userId, repositoryArg(args.repository!)));
    return await requestTargetDeployCore(ctx, userId, { ...args, team_id, cli: !!args.api_token });
  },
});

/** The signing machine hands the cut to a normal, movable Linux target. Keep the handoff and
 * command in one transaction, so even a lost reply cannot enqueue a second finalize. */
export const queueFinalize = mutation({
  args: {
    api_token: v.string(), device_id: v.string(), deploy: v.string(),
    inputs: v.object({
      version: v.string(), source_commit: v.string(), artifact_manifest: v.string(),
      uploaded_after: v.string(), ci_verdict: v.string(), dry_run: v.boolean(),
    }),
  },
  handler: async (ctx, args) => {
    const user = await requireUserOrToken(ctx, args.api_token);
    const cut = await ctx.db.query("deploys").withIndex("by_short_id", q => q.eq("short_id", args.deploy)).first();
    if (!cut?.team_id || !await workspaceGrantsAccess(ctx, user, cut.workspace) ||
        cut.repository !== "codecast-sh/codecast" || cut.target !== "cli" || cut.status !== "running" ||
        cut.entered !== "send" || cut.dispatch || !cut.device_id || cut.device_id !== reportingDevice(args) ||
        cut.started_by?.user_id !== user || cut.sha !== args.inputs.source_commit) {
      throw new Error("Only the machine sending this CLI cut can queue its finalize");
    }
    if (cut.finalize_deploy) return cut.finalize_deploy;
    const inputs = args.inputs;
    if (JSON.stringify(inputs).length > 64_000) throw new Error("Release inputs are too large");
    const manifest = JSON.parse(inputs.artifact_manifest);
    if (manifest.source_commit !== cut.sha || manifest.version !== inputs.version) throw new Error("Manifest does not match the cut");
    const job = await requestTargetDeployCore(ctx, user, {
      team_id: cut.team_id, repository: cut.repository, target: "cli-finalize", sha: cut.sha, auto: true, finalize: inputs,
    });
    await ctx.db.patch(cut._id, { finalize_deploy: job.short_id });
    return job.short_id;
  },
});

/** One published target as the CLI that runs a deploy of it reads it (the file stays the authority for the command). */
export const forDeploy = query({
  args: { api_token: v.optional(v.string()), deploy: v.string() },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    const d = await ctx.db.query("deploys").withIndex("by_short_id", (q) => q.eq("short_id", args.deploy.toLowerCase())).first();
    if (!d || !(await workspaceGrantsAccess(ctx, userId, d.workspace))) return null;
    const t = (await targetRows(ctx, d.workspace, d.repository)).find((r) => r.name === d.target);
    return t ? { name: t.name, repository: t.repository, live: t.live, runs: t.runs } : null;
  },
});

/**
 * Targets that go out by themselves (policy auto): while commits wait and nothing is going out, the newest waiting
 * commit whose deciding CI passed (the target's `ci_workflow`: our runner, a workflow, or all of GitHub's) is asked
 * for at that exact sha, as the target's publisher; a commit with no run of its own takes the run of the push that
 * delivered it and goes out at that push's head (deliveredCi). A newer commit still running or red holds nothing back: the last
 * green one goes. When the deciding CI is a runner, the newest main commit after the oldest waiting one that passed goes,
 * though it touches none of the target's paths (greenCommitHolding). A target whose command sends the tree it runs in rather than a sha (`canRedeploySha`) can only send
 * main's head, so it goes only once the newest waiting commit passed. CI that ended infra (the runner broke) is not a
 * pass, so that commit waits, and it is no failure either. A deploy that failed holds back the commit it failed on and
 * every older one, never a newer commit that passes after it; one that failed before it dispatched anything holds
 * nothing (lastTriedDeploy). Nothing is asked while the target's own last send on its machine
 * has not ended (targetSending), so a target's sends never pile up.
 *
 * A target that starts at merge (`start = "merge"`) goes before its verdict: the newest waiting commit whose CI is
 * running, passed or not started yet (not failed, not infra) is sent at once (mergePick), and its send waits for the
 * verdict itself. One send at a time, as for every target.
 */
export async function autoDeployTargetsCore(ctx: any, repository?: string): Promise<Array<{ target: string; deploy?: string; why?: string }>> {
  const out: Array<{ target: string; deploy?: string; why?: string }> = [];
  const all: Doc<"deploy_targets">[] = await (repository ? ctx.db.query("deploy_targets").withIndex("by_repository_name", (q: any) => q.eq("repository", repository)) : ctx.db.query("deploy_targets")).take(500);
  const rows = all.filter((r: Doc<"deploy_targets">) => r.policy === "auto" && r.runs === "here" && !r.retired_at && r.command && sendersOf(r).length > 0);
  const began: number[] = [];
  for (const t of rows) {
    began.push(out.length);
    if (await activePauseOf(ctx, t.workspace, t.repository)) { out.push({ target: t.name, why: "production is paused" }); continue; }
    const s = await targetState(ctx, t);
    const bySha = canRedeploySha(t);
    const merge = t.start === "merge" && bySha;
    if (s.open || !s.queue.known || !s.queue.commits) continue;
    const waiting = await deliveredCi(ctx, t, s.queue.groups.flatMap((g) => g.commits).sort((a, b) => b.at - a.at));
    const pick = merge ? (await mergePick(ctx, t, waiting)) ?? (await greenCommitHolding(ctx, t, waiting[waiting.length - 1]?.sha))
      : bySha ? (await greenCommitHolding(ctx, t, waiting[waiting.length - 1]?.sha)) ?? waiting.find((c) => c.ci === "passed") : waiting[0]?.ci === "passed" ? waiting[0] : undefined;
    if (!pick) { out.push({ target: t.name, why: merge ? `no waiting commit's CI is running, passed or not started (${waiting[0]?.sha.slice(0, 7)} is ${waiting[0]?.ci})` : bySha ? `no waiting commit's CI passed (${waiting[0]?.sha.slice(0, 7)} is ${waiting[0]?.ci})` : `CI on ${waiting[0]?.sha.slice(0, 7)}, main's newest waiting commit, is ${waiting[0]?.ci}` }); continue; }
    const { last, cooling } = await lastTriedDeploy(ctx, s.history);
    // The failed deploy's commit, placed on main: it holds the pick when it is the pick or newer. A commit that is not
    // among the waiting ones (a tree-sending target records origin's head, a runner target can send a commit that
    // touches none of its paths) is placed by its own place on main; no commit at all (a send that failed before it
    // reported) is placed by when the deploy was asked for: after the pick landed, it carried the pick or something newer.
    const failedAt = last?.status !== "failed" ? undefined
      : last.sha === pick.sha ? pick.at
      : waiting.find((c) => c.sha === last.sha)?.at ?? (last.sha ? (await commitBySha(ctx, t.repository, last.sha))?.main_at : undefined) ?? (last.created_at >= pick.at ? pick.at : undefined);
    if (failedAt !== undefined && failedAt >= pick.at) { out.push({ target: t.name, why: `${last!.short_id} failed${last!.sha ? ` on ${last!.sha.slice(0, 7)}` : ""}` }); continue; }
    if (cooling) { out.push({ target: t.name, why: cooling }); continue; }
    const sending = await targetSending(ctx, t);
    if (sending) { out.push({ target: t.name, why: `${sending.short_id} is still sending on ${t.name}'s machine` }); continue; }
    try {
      const asked = await requestTargetDeployCore(ctx, t.publisher_user_id, { team_id: t.team_id!, target: t.name, repository: t.repository, auto: true, ...(bySha ? { sha: (pick as { send?: string }).send ?? pick.sha } : {}) });
      out.push({ target: t.name, deploy: asked.short_id });
    } catch (err) {
      out.push({ target: t.name, why: err instanceof Error ? err.message : String(err) });
    }
  }
  // Each target's reason, when this pass gave one, is what `cast line deploy targets` shows for its waiting commits.
  for (const [n, t] of rows.entries()) await noteAutoHeld(ctx, t, began[n] < (began[n + 1] ?? out.length) ? out[began[n]].why : undefined);
  return out;
}

export const autoDeployTargets = internalMutation({ args: { repository: v.optional(v.string()) }, handler: async (ctx, args) => autoDeployTargetsCore(ctx, args.repository) });

// ── a ship pass (DP11) ───────────────────────────────────────────────────────

/**
 * Record one `cast ship checkout` pass: its commits, the groups it held back,
 * each deploy step's result. A step that names a target records its deploy,
 * after the push, with the sha that went out (what it pushed, else the tip it
 * built when nothing was pushed); a failed one records a failed deploy.
 */
export const recordShipPass = mutation({
  args: {
    api_token: v.optional(v.string()),
    team_id: v.optional(v.id("teams")),
    repository: v.string(),
    device_id: v.optional(v.string()),
    ok: v.boolean(),
    stage: v.string(),
    reason: v.optional(v.string()),
    base: v.optional(v.string()),
    tip: v.optional(v.string()),
    pushed: v.optional(v.string()),
    pr_url: v.optional(v.string()),
    commits: v.array(v.object({ sha: v.optional(v.string()), message: v.string(), files: v.number(), session_id: v.optional(v.string()), conversation_id: v.optional(v.string()) })),
    held: v.array(v.object({ group: v.string(), paths: v.number(), note: v.optional(v.string()) })),
    deploys: v.array(v.object({
      name: v.string(), stage: v.string(), ok: v.boolean(), target: v.optional(v.string()), output: v.optional(v.string()), dirty: v.optional(v.number()),
      // The push the step made, as deploy.sh reports it (changesDeploy.markDeploy takes the same): the machine, the
      // path, the names it put on the target and took off it, and how long before this call its diff read prod.
      machine: v.optional(v.string()),
      via: v.optional(v.literal("deploy.sh")),
      adds: v.optional(v.array(v.string())),
      drops: v.optional(v.array(v.string())),
      changes_read_age_ms: v.optional(v.number()),
      // How long before this call the step's push finished (ms, by the shipper's clock): the pass records at its end,
      // minutes after the push, and the deploy went live when it pushed.
      pushed_age_ms: v.optional(v.number()),
    })),
    started_at: v.number(),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    const repository = repositoryArg(args.repository);
    const { workspace, teamId } = await deployWorkspaceFor(ctx, userId, repository, args.team_id);
    const now = Date.now();
    const passId = await ctx.db.insert("ship_passes", {
      workspace,
      ...(teamId ? { team_id: teamId } : {}),
      repository,
      user_id: userId,
      ...(args.device_id ? { device_id: args.device_id } : {}),
      ok: args.ok,
      stage: args.stage,
      ...(args.reason ? { reason: args.reason.slice(-2000) } : {}),
      ...(args.base ? { base: args.base } : {}),
      ...(args.pushed ? { pushed: args.pushed } : {}),
      ...(args.pr_url ? { pr_url: args.pr_url } : {}),
      commits: args.commits.slice(0, 200).map((c) => {
        const conv = c.conversation_id ? ctx.db.normalizeId("conversations", c.conversation_id) : null;
        return { ...(c.sha ? { sha: c.sha } : {}), message: c.message.slice(0, 300), files: c.files, ...(c.session_id ? { session_id: c.session_id } : {}), ...(conv ? { conversation_id: conv } : {}) };
      }),
      held: args.held.slice(0, 100),
      deploys: [],
      started_at: args.started_at,
      finished_at: now,
    });
    const user = await ctx.db.get(userId);
    const startedBy = { kind: "person" as const, name: user?.name ?? user?.github_username ?? "someone", user_id: userId };
    const sha = (args.pushed ?? args.tip)?.toLowerCase();
    const deploys = [];
    for (const step of args.deploys) {
      let deploy: string | null = null;
      if (step.target && sha) {
        deploy = await recordDeployMarker(ctx, {
          workspace,
          ...(teamId ? { team_id: teamId } : {}),
          target: step.target,
          sha,
          repository,
          source: "cast ship checkout",
          started_by: startedBy,
          status: step.ok ? "live" : "failed",
          ...(step.ok ? {} : { note: (step.output ?? "").slice(-1500) || `${step.name} failed` }),
          ...(!args.pushed && step.ok ? { note: `deployed from ${sha.slice(0, 10)}, which the ship did not push` } : {}),
          ...(step.dirty ? { dirty: step.dirty } : {}),
          ...(step.machine?.trim() ? { machine: step.machine.trim() } : {}),
          ...(step.via ? { pushed_via: step.via } : {}),
          // Sent exactly when the push's diff ran, empty or not: a deploy whose diff ran is evidence of what its tree held.
          ...(step.adds ? { adds: step.adds } : {}),
          ...(step.drops ? { drops: step.drops } : {}),
          ...(step.changes_read_age_ms != null ? { changes_read_at: now - Math.max(0, step.changes_read_age_ms) } : {}),
          ship_pass_id: passId,
          push: true,
          at: step.pushed_age_ms != null ? now - Math.max(0, step.pushed_age_ms) : now,
        });
      }
      deploys.push({ name: step.name, stage: step.stage, ok: step.ok, ...(step.target ? { target: step.target } : {}), ...(deploy ? { deploy } : {}), ...(step.output ? { output: step.output.slice(-3000) } : {}) });
    }
    await ctx.db.patch(passId, { deploys });
    return { pass: String(passId), deploys: deploys.map((d) => ({ name: d.name, deploy: d.deploy ?? null })) };
  },
});

// ── live readers ─────────────────────────────────────────────────────────────

export const jsonReaderTargets = internalQuery({
  args: { workspace: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const rows: Doc<"deploy_targets">[] = args.workspace
      ? await ctx.db.query("deploy_targets").withIndex("by_workspace_repository", (q) => q.eq("workspace", args.workspace!)).take(200)
      : await ctx.db.query("deploy_targets").take(500);
    return rows.filter((r) => !r.retired_at && r.live.kind === "json").map((r) => ({ _id: r._id, live: r.live as Extract<DeployLiveReader, { kind: "json" }>, last: r.last_read ?? null }));
  },
});

/** What a json reader read: a changed sha records the deploy that put it there. */
export const recordLiveRead = internalMutation({
  args: { target_id: v.id("deploy_targets"), sha: v.optional(v.string()), version: v.optional(v.string()), error: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const t = await ctx.db.get(args.target_id);
    if (!t) return null;
    const now = Date.now();
    if (args.error || !args.sha) {
      await ctx.db.patch(t._id, { last_read: { ...(t.last_read ?? {}), at: now, error: args.error ?? "the document names no commit" } });
      return null;
    }
    const changed = t.last_read?.sha !== args.sha || (args.version && t.last_read?.version !== args.version);
    await ctx.db.patch(t._id, { last_read: { sha: args.sha, ...(args.version ? { version: args.version } : {}), at: now, sha_at: now } });
    if (!changed) return null;
    return await recordDeployMarker(ctx, {
      workspace: t.workspace,
      ...(t.team_id ? { team_id: t.team_id } : {}),
      target: t.name,
      sha: args.sha,
      ...(args.version ? { version: args.version } : {}),
      repository: t.repository,
      source: LIVE_READER_SOURCE,
      ...(t.live.kind === "json" ? { url: t.live.url } : {}),
      at: now,
    });
  },
});

/** Read every json live reader (a release's latest.json) and record what changed. */
export const pollLiveReaders = internalAction({
  args: { workspace: v.optional(v.string()) },
  handler: async (ctx, args): Promise<number> => {
    const targets = await ctx.runQuery(internal.deployTargets.jsonReaderTargets, { workspace: args.workspace });
    let recorded = 0;
    for (const t of targets) {
      try {
        const refusal = liveReaderUrlRefusal(t.live.url);
        if (refusal) throw new Error(refusal);
        // Every redirect hop, and every address a name resolves to, is checked before it is requested.
        let res: Response;
        try {
          res = await guardedFetch(t.live.url, { headers: { Accept: "application/json", "Cache-Control": "no-cache" }, signal: AbortSignal.timeout(10_000) }, { maxRedirects: 5 });
        } catch (err) {
          // A refusal names only the host; any other failure says nothing about what answered inside the network.
          throw err instanceof RefusedHostError ? err : new Error(`${t.live.url} could not be read`);
        }
        if (res.status >= 300 && res.status < 400) throw new Error(`${t.live.url} redirected more than 5 times`);
        if (!res.ok) throw new Error(`${t.live.url} answered ${res.status}`);
        const { sha, version } = readJsonLive(t.live, await res.json());
        const r = await ctx.runMutation(internal.deployTargets.recordLiveRead, { target_id: t._id, ...(sha ? { sha } : {}), ...(version ? { version } : {}) });
        if (r) recorded++;
      } catch (err) {
        await ctx.runMutation(internal.deployTargets.recordLiveRead, { target_id: t._id, error: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
      }
    }
    return recorded;
  },
});


// ── backfill: main's order, CI and GitHub deploy statuses (DP14) ─────────────

async function gh(token: string, path: string): Promise<any | null> {
  const res = await fetch(`https://api.github.com${path}`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" } });
  return res.ok ? await res.json() : null;
}

export const backfillTarget = internalQuery({
  args: { repository: v.string() },
  handler: async (ctx, args): Promise<{ team_id: Id<"teams">; contexts: string[] } | null> => {
    const repository = normalizeRepository(args.repository);
    const team = await resolveTeamForRepository(ctx, repository);
    if (!team) return null;
    const targets = (await ctx.db.query("deploy_targets").withIndex("by_repository_name", (q) => q.eq("repository", repository)).take(50)).filter((r) => !r.retired_at);
    return { team_id: team, contexts: [...new Set(targets.flatMap((t) => (t.live.kind === "github-status" ? [t.live.context] : [])))] };
  },
});

/** Commits of main read back from GitHub, oldest first: each upserted with its files and stamped in main's order. */
export const backfillMainCommits = internalMutation({
  args: {
    repository: v.string(),
    team_id: v.id("teams"),
    branch: v.string(),
    commits: v.array(v.object({ sha: v.string(), message: v.string(), author_name: v.string(), author_email: v.string(), author_login: v.optional(v.string()), at: v.number(), files: v.optional(v.array(v.string())) })),
  },
  handler: async (ctx, args) => upsertMainCommits(ctx, args),
});

const mainCommitValidator = v.object({ sha: v.string(), message: v.string(), author_name: v.string(), author_email: v.string(), author_login: v.optional(v.string()), at: v.number(), files: v.optional(v.array(v.string())) });

/**
 * Main's commits as a checkout reports them, for a repository no GitHub installation routes (a local bare remote,
 * another host): webhooks never see it, so this is how its targets get a waiting queue. A repository the App
 * covers is left to its webhooks and backfill.
 */
export const reportMainCommits = mutation({
  args: { api_token: v.optional(v.string()), team_id: v.id("teams"), repository: v.string(), branch: v.string(), commits: v.array(mainCommitValidator) },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    await requireTeamMembership(ctx, userId, args.team_id);
    const repository = repositoryArg(args.repository);
    if (await resolveTeamForRepository(ctx, repository)) return { skipped: "GitHub reports this repository's commits" };
    return await upsertMainCommits(ctx, { repository, team_id: args.team_id, branch: args.branch, commits: args.commits.slice(0, 300) });
  },
});
export const backfillCi = internalMutation({
  args: { team_id: v.id("teams"), rows: v.array(v.object({ repository: v.string(), sha: v.string(), name: v.string(), kind: v.union(v.literal("workflow"), v.literal("suite")), run_id: v.optional(v.string()), path: v.optional(v.string()), status: v.string(), conclusion: v.optional(v.string()), url: v.optional(v.string()), started_at: v.number() })) },
  handler: async (ctx, args) => {
    let n = 0;
    for (const r of args.rows) if (await recordCommitCi(ctx, r, args.team_id, { backfill: true })) n++;
    return n;
  },
});

export const backfillStatuses = internalMutation({
  args: { rows: v.array(v.object({ repository: v.string(), sha: v.string(), context: v.string(), state: v.string(), url: v.optional(v.string()), description: v.optional(v.string()), at: v.number() })) },
  handler: async (ctx, args) => {
    const out: string[] = [];
    for (const r of args.rows) out.push(...(await recordGithubDeployStatus(ctx, { ...r, on_default_branch: true })));
    return out;
  },
});

/**
 * Read a repository's default branch back from GitHub: its last `commits`
 * commits in order with their files, the CI on each (workflow runs and other
 * apps' check suites), and the deploy statuses its github-status targets name.
 *   packages/convex/run.sh deployTargets:backfill '{"repository":"codecast-sh/codecast","commits":150}'
 */
export const backfill = internalAction({
  // offset: commits back from main's head to start at, so a long history is read in passes of up to 500, newest first.
  args: { repository: v.string(), commits: v.optional(v.number()), files: v.optional(v.boolean()), offset: v.optional(v.number()), ci: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<Record<string, unknown>> => {
    const repository = normalizeRepository(args.repository);
    const target: { team_id: Id<"teams">; contexts: string[] } | null = await ctx.runQuery(internal.deployTargets.backfillTarget, { repository });
    const installation: any = target ? await ctx.runQuery(internal.githubApp.getInstallationForRepoInTeam, { repository, team_id: target.team_id }) : null;
    if (!target || !installation?.installation_id) return { error: "no team installation routes this repository" };
    const { token } = await getInstallationToken(ctx, { installation_id: installation.installation_id });
    const repo = await gh(token, `/repos/${repository}`);
    const branch: string = repo?.default_branch ?? "main";
    const want = Math.min(args.commits ?? 150, 500);
    const offset = Math.max(0, Math.floor((args.offset ?? 0) / 100) * 100);
    const listed: any[] = [];
    for (let page = offset / 100 + 1; listed.length < want && page <= offset / 100 + 5; page++) {
      const batch = await gh(token, `/repos/${repository}/commits?sha=${encodeURIComponent(branch)}&per_page=100&page=${page}`);
      if (!Array.isArray(batch) || !batch.length) break;
      listed.push(...batch);
      if (batch.length < 100) break;
    }
    // GitHub lists newest first along the branch; main's order is the reverse.
    const ordered = listed.slice(0, want).reverse();
    const commits = [];
    for (const c of ordered) {
      let files: string[] | undefined;
      if (args.files !== false) {
        const full = await gh(token, `/repos/${repository}/commits/${c.sha}`);
        files = Array.isArray(full?.files) ? full.files.map((f: any) => String(f.filename)).slice(0, 300) : undefined;
      }
      const at = Date.parse(c.commit?.committer?.date ?? c.commit?.author?.date ?? "");
      commits.push({
        sha: c.sha,
        message: String(c.commit?.message ?? ""),
        author_name: String(c.commit?.author?.name ?? "Unknown"),
        author_email: String(c.commit?.author?.email ?? ""),
        ...(c.author?.login ? { author_login: c.author.login } : {}),
        at: Number.isFinite(at) ? at : Date.now(),
        ...(files ? { files } : {}),
      });
    }
    let inserted = 0;
    let stamped = 0;
    for (let i = 0; i < commits.length; i += 25) {
      const r = await ctx.runMutation(internal.deployTargets.backfillMainCommits, { repository, team_id: target.team_id, branch, commits: commits.slice(i, i + 25) });
      inserted += r.inserted;
      stamped += r.ordered;
    }
    // CI: the default branch's workflow runs, newest pages, and each recent commit's other apps' suites.
    const ciRows: any[] = [];
    for (let page = 1; args.ci !== false && page <= 4; page++) {
      const body = await gh(token, `/repos/${repository}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=100&page=${page}`);
      const runs: any[] = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
      for (const run of runs) {
        const row = workflowRunCi({ workflow_run: run, repository: { full_name: repository, default_branch: branch }, workflow: { name: run.name } });
        if (row) ciRows.push(row);
      }
      if (runs.length < 100) break;
    }
    const statusRows: any[] = [];
    for (const c of args.ci === false ? [] : ordered.slice(-60)) {
      const suites = await gh(token, `/repos/${repository}/commits/${c.sha}/check-suites?per_page=50`);
      for (const s of suites?.check_suites ?? []) {
        const row = checkSuiteCi({ check_suite: { ...s, head_branch: branch }, repository: { full_name: repository, default_branch: branch } });
        if (row) ciRows.push(row);
      }
      if (target.contexts.length) {
        const st = await gh(token, `/repos/${repository}/commits/${c.sha}/status`);
        for (const s of st?.statuses ?? []) {
          if (!target.contexts.includes(s.context)) continue;
          const at = Date.parse(s.updated_at ?? s.created_at ?? "");
          statusRows.push({ repository, sha: c.sha, context: s.context, state: s.state, ...(s.target_url ? { url: s.target_url } : {}), ...(s.description ? { description: String(s.description).slice(0, 500) } : {}), at: Number.isFinite(at) ? at : Date.now() });
        }
      }
    }
    let ci = 0;
    for (let i = 0; i < ciRows.length; i += 50) ci += await ctx.runMutation(internal.deployTargets.backfillCi, { team_id: target.team_id, rows: ciRows.slice(i, i + 50) });
    statusRows.sort((a, b) => a.at - b.at);
    const deploys = statusRows.length ? await ctx.runMutation(internal.deployTargets.backfillStatuses, { rows: statusRows }) : [];
    return { branch, commits: commits.length, inserted, stamped, ci, statuses: statusRows.length, deploys };
  },
});

/** Read a team's json live readers now (the CLI's `targets` view asks for it after a publish). */
export const pollNow = action({
  args: { api_token: v.optional(v.string()), team_id: v.id("teams") },
  handler: async (ctx, args): Promise<number> => {
    await ctx.runQuery(internal.deployTargets.assertMember, { api_token: args.api_token, team_id: args.team_id });
    return await ctx.runAction(internal.deployTargets.pollLiveReaders, { workspace: teamKey(args.team_id) });
  },
});

export const assertMember = internalQuery({
  args: { api_token: v.optional(v.string()), team_id: v.id("teams") },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    if (!(await workspaceGrantsAccess(ctx, userId, teamKey(args.team_id)))) throw new Error("Not a member of that team");
    return true;
  },
});

/**
 * Record a deploy that went live at a known time from outside any path codecast saw (a release before its target
 * was declared, a replayed payload), as its marker would have.
 *   packages/convex/run.sh deployTargets:recordPastDeploy '{"repository":"o/r","target":"desktop","sha":"…","version":"1.1.128","at":1793000000000,"source":"release history"}'
 */
export const recordPastDeploy = internalMutation({
  args: { repository: v.string(), target: v.string(), sha: v.string(), version: v.optional(v.string()), at: v.number(), source: v.string(), note: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const repository = normalizeRepository(args.repository);
    const t = (await ctx.db.query("deploy_targets").withIndex("by_repository_name", (q) => q.eq("repository", repository).eq("name", args.target)).take(5)).find((r) => !r.retired_at);
    if (!t) throw new Error(`No target ${args.target} published for ${repository}`);
    return await recordDeployMarker(ctx, {
      workspace: t.workspace, ...(t.team_id ? { team_id: t.team_id } : {}), target: t.name, sha: args.sha.toLowerCase(),
      ...(args.version ? { version: args.version } : {}), repository, source: args.source, ...(args.note ? { note: args.note } : {}), at: args.at,
    });
  },
});

/** Correct the sha a recorded outside deploy names (a hand-seeded past deploy written with the wrong commit). */
export const correctDeploySha = internalMutation({
  args: { deploy: v.string(), sha: v.string() },
  handler: async (ctx, args) => {
    const d = await ctx.db.query("deploys").withIndex("by_short_id", (q) => q.eq("short_id", args.deploy.toLowerCase())).first();
    if (!d) throw new Error(`No deploy ${args.deploy}`);
    if (d.trigger !== "outside") throw new Error(`${d.short_id} was sent by codecast; its sha is what its path reported`);
    // Its place on main is the corrected sha's: fillDeployRange stamps it again.
    await ctx.db.patch(d._id, { sha: args.sha.toLowerCase(), cut_at: undefined, commits: undefined, previous_sha: undefined, updated_at: Date.now() });
    await fillDeployRange(ctx, d._id);
    return { short_id: d.short_id, sha: args.sha.toLowerCase() };
  },
});

/**
 * Fill what a target's past deploys carried, for deploys recorded before their range and links were kept: a live
 * deploy with no commits gets its range on main, and carried commits get the tasks they link and their session.
 */
export const backfillDeployRanges = internalMutation({
  args: { team_id: v.id("teams"), target: v.string(), take: v.optional(v.number()) },
  handler: async (ctx, args) => {
    let ranged = 0, linked = 0, uncarried = 0;
    // A target no line deploys to carries no line fixes (deployCarries.carriesForMarker); earlier markers gave it them all.
    const lineTarget = (await lineDeployTargets(ctx, teamKey(args.team_id))).has(args.target);
    // Oldest first, so each deploy's previous live deploy is already settled when its range is read.
    for (const d of (await targetDeploys(ctx, teamKey(args.team_id), args.target, args.take ?? 60)).reverse()) {
      if (!lineTarget && d.carries.length) {
        await ctx.db.patch(d._id, { carries: [], updated_at: Date.now() });
        uncarried++;
      }
      if (d.status !== "live") continue;
      if (!d.commits?.length) {
        await fillDeployRange(ctx, d._id);
        if ((await ctx.db.get(d._id))?.commits?.length) ranged++;
        continue;
      }
      if (!d.repository) continue;
      // Re-read each carried commit, so it keeps the tasks it links and the session behind it (commitSession).
      const rows = [];
      for (const c of d.commits) rows.push(await commitBySha(ctx, d.repository, c.sha));
      if (rows.some((r) => !r)) continue;
      const commits = await deployCommitsOf(ctx, rows as Doc<"commits">[]);
      if (JSON.stringify(commits) !== JSON.stringify(d.commits)) {
        await ctx.db.patch(d._id, { commits, updated_at: Date.now() });
        linked++;
      }
    }
    return { ranged, linked, uncarried };
  },
});
