// Deploys as objects (docs/architecture/deploys.md). One row per version that
// went live, or was asked to, on one target. Two writers:
//
//  - The line's deploy stage (DP2): `request` takes the project's shipped
//    fixes that no live deploy has carried yet and asks for one deploy that
//    sends them together. The machine that publishes the line profile runs the
//    team's deploy path (`cast line deploy run dp-N`) and reports through
//    `report`.
//  - A deploy marker (DP1): `recordDeployMarker`, called by
//    changesDeploy.markDeploy (`cast ship mark`) and by ingest's deploy items.
//    A marker finishes the line's open deploy on the same target, enriches the
//    deploy it already recorded, or records a deploy nobody asked for, carrying
//    the fixes the history's rule says it carried.
//
// What happened after (DP5) is derived at read: the carried problems'
// findings after the deploy went live, and the error groups that started or
// came back in its window.

import { v } from "convex/values";
import { internalMutation, mutation, query } from "./functions";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { requireUserOrToken } from "./lib/auth";
import { linkReaderFor, resolveWorkspaceKey, runsForWorkspace, workspaceGrantsAccess, type LinkReader } from "./lib/access";
import { nextShortId } from "./counters";
import { enqueueConfigCommand } from "./users";
import { deployRan, deployRunSteps, stopRunOfClosed } from "./deploySendHold";
import { closeCut, fileCutFailure, sendDeadline, sweepCut } from "./lib/deployFinalize";
import { watchFromLive } from "./lib/deployWatch";
import { exitReportArgs, reportExit } from "./lib/deployExitReport";
import { mayReportDeploy } from "./lib/deployReporter";
import { normalizeRepository } from "./lib/gitRefs";
import { personName, projectsSharingRoot, readableProjectFor } from "./lib/deployProjects";
import { deployIsLive } from "@codecast/shared/contracts/causeHistory";
import { deployCannotPush, deployNoteHeadline, normalizeRoleHandle } from "@codecast/shared/contracts/lineDeploy";
import { emitNotification } from "./notificationRouter";
import { deployAllowance, deployGrantOf, type DeployAllowance } from "./lib/deployAllowance";
import { countersFor } from "./lib/orgCaps";
import { tellRole } from "./pendingMessages";
import { liveRoleByHandle } from "./lib/orgAccess";
import { scheduleTriggerMatch } from "./lib/triggerMatch";
import { requestTargetDeployCore, fillDeployRange } from "./deployTargets";
import { performRequestRepoIcon } from "./repoIcons";
import { afterFor, shapeView } from "./deploysView";
import { devPushedOver, targetBehind } from "./deployTargetsState";
import { pauseOfMachineTarget } from "./deployDispatch";
import { kickAutoDeploy } from "./deployTargetsCi";
import { reportingDevice, reportSendPhase, moveStoppedSend, staleSender } from "./deploySenders";
import { DEPLOY_FAILED_EVENT, DEPLOY_LIVE_EVENT } from "@codecast/shared/contracts";
import {
  carriesForMarker,
  deployRowOf,
  isLiveDeploy,
  runIdOf,
  sameSha,
  workspaceDeploys,
  workspaceMerges,
} from "./deployCarries";
import { stageTextAlert } from "./lib/textRail";
import { carriedAt, closeSuperseded, deployByRef, deploysOfRun, DISPATCH_SKEW_MS, fallbackCuts, finishable, liveOf, MARKER_SCAN, OPEN, reportSettles, urlFields } from "./lib/deployRows";
import type { DeployMarker } from "./lib/deployMarker";
import { capNames, deployDropper, NAME_MAX, newNames, noticeDroppedWork, scheduleDroppedWork } from "./lib/droppedWork";
import {
  actionsRunKey,
  DAY,
  DEPLOY_SHORT_ID_PREFIX,
  liveDeploys,
  normalizeDeployTarget,
  waitingMerges,
  type DeployMerge,
} from "@codecast/shared/contracts/deploys";

/** A line deploy older than this, still waiting for its marker, no longer takes one. */
const OPEN_DEPLOY_MAX_AGE_MS = DAY;
export const NOTE_MAX = 2000;
/** The source a json live reader's marker carries (deployTargets.recordLiveRead): a report of what the target runs. */
export const LIVE_READER_SOURCE = "live reader";
/** A role asks for a deploy only once the newest waiting fix has sat this long, so a burst of merges goes out as one deploy. */
export const DEPLOY_SETTLE_MS = 30 * 60 * 1000;
const COMMITS_MAX = 200;

/** Whether a deploy is in a project's scope: its own project, else its repository's projects, else (a workspace-wide source) every project. */
function inScope(d: Pick<Doc<"deploys">, "project_id" | "repository">, projectId: string | null, repositories: ReadonlySet<string> | null): boolean {
  if (d.project_id) return !projectId || String(d.project_id) === projectId;
  if (d.repository && repositories) return repositories.has(d.repository);
  return true;
}

/** The project's waiting set: its merges no live deploy carried and no open line deploy is sending. */
async function waitingFor(ctx: any, project: Doc<"projects">, workspace: string, now: number) {
  const projectId = String(project._id);
  const [merges, deploys] = await Promise.all([workspaceMerges(ctx, workspace, now), workspaceDeploys(ctx, workspace)]);
  const mine = deploys.filter((d) => inScope(d, projectId, null));
  const live = mine.filter(isLiveDeploy).map(deployRowOf);
  // What an open deploy is sending, by run and by problem (a landed fix has no run).
  const sending = new Set(mine.filter((d) => OPEN.has(d.status)).flatMap((d) => d.carries.flatMap((c) => [String(c.task_id), ...(c.run_id ? [String(c.run_id)] : [])])));
  // One deploy ships one checkout: every project whose line publishes from the same root waits on it (Union's eight lines, one repo).
  const shipped = await projectsSharingRoot(ctx, project, workspace);
  const waiting = waitingMerges(merges.filter((m) => !!m.project_id && shipped.has(m.project_id)), live).filter((m) => !sending.has(m.run_id) && !sending.has(m.task_id));
  const open = mine.find((d) => OPEN.has(d.status)) ?? null;
  return { waiting, open };
}

// ── the marker path (DP1) ─────────────────────────────────────────────────────

/**
 * Record a deploy marker as a deploy object, once. Returns the deploy's short
 * id, or null when the marker names a place no user reaches (a laptop's boot).
 *
 *  1. The deploy this marker already recorded (same target and sha or
 *     version): enriched with what the marker adds.
 *  2. An open line deploy on the same target, asked for within a day: the
 *     marker finishes it (live, with the sha).
 *  3. Otherwise a deploy of its own, started outside the line, carrying the
 *     fixes the history's rule says it carried.
 *
 * Unless it names its deploy or run, a marker that is dirty or added or
 * dropped names is a deploy of its own. Any other marker that reports a deploy
 * already made (a live reader, a GitHub status, a backfill) lands on any live
 * deploy of its sha, clean or dirty; a fresh push (`push`) lands only on the
 * clean deploy the target runs now, with no dev push on top of it (a retry).
 *
 * Names the write newly drops are told to whoever's uncommitted push put them
 * there (noticeDroppedWork, once this write commits).
 */
export async function recordDeployMarker(ctx: any, m: DeployMarker): Promise<string | null> {
  const target = normalizeDeployTarget(m.target);
  if (!target || !deployIsLive({ environment: target })) return null;
  const now = Date.now();
  const status = m.status ?? "live";
  const repository = m.repository ? normalizeRepository(m.repository) : undefined;
  const recent = await workspaceDeploys(ctx, m.workspace, MARKER_SCAN);
  // The push's diff ran exactly when it reports adds and drops (each possibly empty); an older cast, or a prod the diff
  // could not read, reports neither, and its row records neither.
  const diffRan = Array.isArray(m.adds) || Array.isArray(m.drops);
  const adds = diffRan ? capNames(m.adds) : undefined;
  const drops = diffRan ? capNames(m.drops) : undefined;
  const machine = m.machine?.slice(0, NAME_MAX);

  const named = m.deploy ? recent.find((d) => d.short_id === m.deploy!.toLowerCase()) ?? (await deployByRef(ctx, m.deploy)) : null;
  const ownNamed = named && named.workspace === m.workspace && named.target === target ? named : null;
  // A workflow run's marker never lands on a deploy another run carries: two runs of one sha are two deploys.
  const ownRun = m.workflow_run ? (await deploysOfRun(ctx, m.workflow_run)).find((d) => d.workspace === m.workspace && d.target === target) : undefined;
  const runFree = (d: Doc<"deploys">) => !m.workflow_run || !d.workflow_run;
  // A dispatched run that starts with codecast's send is the deploy it sent: the send dispatches only when no run of the
  // workflow is going (deployDispatch.send). GitHub's first delivery can come before it fills in the run-name, naming
  // only main's head, so a run is matched by its send, not its sha; one whose name names another commit is not it
  // (rollback dp-6209's run became a deploy of its own and its pause cancelled it, 2026-12-16).
  const sentRun = m.workflow_run && m.dispatched ? recent.find((d) =>
    d.target === target && d.status === "requested" && !d.workflow_run && (d.dispatch?.state === "sending" || d.dispatch?.state === "sent")
    && (!d.repository || !repository || d.repository === repository)
    && (!m.sha_named || (!!m.sha && sameSha(d.sha, m.sha)))
    && (m.started_at ?? m.at) >= d.dispatch.at - DISPATCH_SKEW_MS,
  ) : undefined;
  // A run that went live may be the target's live deploy another path already recorded; a run still going, failed,
  // or shipping the sha of a superseded deploy (a rollback) is a deploy of its own.
  const currentLive = m.workflow_run ? liveOf(recent, target, repository) : undefined;
  // A push (`cast ship mark`, a ship pass's deploy step) speaks for the target as it runs now: it lands only on the
  // target's current live deploy (or the deploy that already holds its event, a report of it again). An older live
  // deploy of the sha was replaced since, so the sha going live again is a deploy of its own. Any other marker (a
  // status re-sent for an old commit, a past deploy, a backfill) reports a deploy already recorded: it lands on any
  // live deploy of its sha.
  const push = !!m.push;
  const runningNow = liveOf(recent, target, repository);
  // A push over someone's dev push put the committed tree back: what runs changed, so it is a deploy of its own.
  const overDevPush = push && !!runningNow && (await devPushedOver(ctx, runningNow));
  // A push that changed what runs (uncommitted files, names it added or dropped) is a deploy of its own: two people's
  // dirty trees of one HEAD are two deploys, and folding one into the other hides what it dropped. Only a clean push
  // that changed nothing is the clean live deploy of its sha again (a retry). It may still finish an open deploy or
  // the one it names.
  const changes = !!m.dirty || !!adds?.length || !!drops?.length;
  const liveMatch = (d: Doc<"deploys">) => d.status === "live" && (m.workflow_run
    // A dirty push of a sha is not the run's clean deploy of it.
    ? status === "live" && d === currentLive && !!d.dirty === !!m.dirty
    : (!changes && (!push || (!d.dirty && d === runningNow && !overDevPush))) || (!!m.event_id && d.event_ids.some((e) => String(e) === String(m.event_id))));

  // A push carrying uncommitted files is that person's own deploy: it finishes a deploy only when it names it
  // (--deploy dp-N), never one somebody else asked for, or its work would be recorded as theirs.
  const uncommitted = push && !!m.dirty;
  // A flow run's own deploy (ship_run) is one per run: two runs ending Live at one sha are two deploys, each carrying
  // its task. It never lands on another deploy (the run's end updates its own, lib/runDeploy.ts).
  const own = !!m.ship_run;
  // A send that fell back to its target's GitHub cut (DP13) is finished by its reader's report of a later commit.
  const { candidates, cutHolds } = await fallbackCuts(ctx, recent, m.sha, m.source === LIVE_READER_SOURCE, target, repository);
  const same = ownNamed || ownRun || sentRun || (own ? undefined : candidates.find((d) =>
    d.target === target && (liveMatch(d) || (OPEN.has(d.status) && !uncommitted)) && runFree(d)
    && (!d.repository || !repository || d.repository === repository)
    && ((m.sha && sameSha(d.sha, m.sha)) || (!m.sha && m.version && d.version === m.version)),
  ));
  const open = same ?? (uncommitted || own ? undefined : candidates.find((d) =>
    d.target === target && OPEN.has(d.status) && now - d.created_at < OPEN_DEPLOY_MAX_AGE_MS && runFree(d)
    && (!d.repository || !repository || d.repository === repository)
    // A deploy asked for at an earlier sha (a redeploy, a rollback) is finished only by its own sha.
    && (!d.action || d.action === "deploy" || !d.sha || (m.sha && sameSha(d.sha, m.sha)))
    // A run's marker finishes an open deploy only when it ships that deploy's sha, or the deploy names none yet.
    && (!m.workflow_run || !d.sha || (m.sha && sameSha(d.sha, m.sha)))
    // A deploy a source opened for one sha (Railway's pending status) is that sha's: the same source's report of
    // another sha (an older push finishing after a newer one started) is a deploy of its own.
    && (d.source !== m.source || !d.sha || !m.sha || sameSha(d.sha, m.sha))
    // A deploy codecast sends through GitHub (DP18) is finished only by its own sha: a queued one has sent nothing yet.
    && (!d.dispatch || cutHolds.has(d.short_id) || !!(m.sha && sameSha(d.sha, m.sha))),
  ));

  // The same failure reported again (a redelivery, a backfill) enriches the failed deploy it already recorded.
  const failedBefore = !open && !own && !m.workflow_run && status === "failed" && m.sha
    ? recent.find((d) => d.target === target && d.status === "failed" && sameSha(d.sha, m.sha) && (!d.repository || !repository || d.repository === repository))
    : null;
  if (failedBefore) {
    const patch: Partial<Doc<"deploys">> = {};
    if (m.note && !failedBefore.note) patch.note = m.note.slice(-NOTE_MAX);
    if (m.url && !failedBefore.url) Object.assign(patch, urlFields(m.url));
    if (Object.keys(patch).length) await ctx.db.patch(failedBefore._id, { ...patch, updated_at: now });
    return failedBefore.short_id;
  }

  if (open) {
    if (await carriedAt(ctx, open, m.sha, sameSha)) return open.superseded_by!;
    const patch: Partial<Doc<"deploys">> = { updated_at: now };
    if (m.event_id && !open.event_ids.some((e) => String(e) === String(m.event_id))) patch.event_ids = [...open.event_ids, m.event_id];
    if (finishable(open)) {
      if (status === "running") patch.status = "running";
      else { patch.status = status; patch.finished_at = now; if (status === "live") patch.live_at = m.at; }
      if (open.superseded_by) patch.superseded_by = undefined;
    }
    // The deploy path that names its deploy, a run whose name now names its commit, or a live reader (what the target
    // reports it runs: a CLI release cut from a newer green commit than the one asked for) says what actually went
    // out; otherwise the first sha stands.
    const says = ((ownNamed || m.source === LIVE_READER_SOURCE) && (open.action ?? "deploy") === "deploy") || (m.sha_named && open === ownRun);
    if (m.sha && (!open.sha || (says && !sameSha(open.sha, m.sha)))) patch.sha = m.sha;
    if (m.no_runner && (patch.status ?? open.status) === "failed") patch.no_runner = true;
    if (m.note && (!open.note || (patch.no_runner && patch.status))) patch.note = m.note.slice(-NOTE_MAX);
    if (m.dirty && !open.dirty) patch.dirty = m.dirty;
    if (m.ship_pass_id && !open.ship_pass_id) patch.ship_pass_id = m.ship_pass_id;
    if (m.version && !open.version) patch.version = m.version;
    if (repository && !open.repository) patch.repository = repository;
    if (m.url && !open.url) Object.assign(patch, urlFields(m.url));
    if (m.previous_sha && !open.previous_sha) patch.previous_sha = m.previous_sha;
    if (m.commits?.length && !open.commits?.length) patch.commits = m.commits.slice(0, COMMITS_MAX);
    if (m.source_id && !open.source_id) patch.source_id = m.source_id;
    if (machine && !open.machine) patch.machine = machine;
    if (m.pushed_via && !open.pushed_via) patch.pushed_via = m.pushed_via;
    if (adds) patch.adds = capNames(open.adds, adds);
    if (drops) patch.drops = capNames(open.drops, drops);
    if (m.changes_read_at != null) patch.changes_read_at = Math.max(open.changes_read_at ?? 0, m.changes_read_at);
    if (open.finalize_deploy && patch.status && !OPEN.has(patch.status) &&
        await closeCut(ctx, open, now, patch.status !== "live")) return open.short_id;
    await ctx.db.patch(open._id, patch);
    await stampEvent(ctx, m.event_id, open.short_id);
    if (patch.status && patch.status !== open.status) await onDeployStatus(ctx, open._id, m.quiet);
    // Whoever pushed is the dropper, not whoever asked for the deploy the push finished (a role, another person).
    if (patch.drops && (patch.status ?? open.status) === "live") await scheduleDroppedWork(ctx, deployDropper({ ...open, ...patch }), newNames(patch.drops, open.drops), m.started_by);
    return open.short_id;
  }

  const shortId = await nextShortId(ctx.db, DEPLOY_SHORT_ID_PREFIX);
  const base = {
    short_id: shortId,
    workspace: m.workspace,
    ...(m.team_id ? { team_id: m.team_id } : {}),
    ...(m.project_id ? { project_id: m.project_id } : {}),
    target,
    status,
    trigger: "outside" as const,
    ...(m.started_by ? { started_by: m.started_by } : {}),
    source: m.source,
    ...(m.source_id ? { source_id: m.source_id } : {}),
    event_ids: m.event_id ? [m.event_id] : [],
    ...(repository ? { repository } : {}),
    ...(m.sha ? { sha: m.sha } : {}),
    ...(m.previous_sha ? { previous_sha: m.previous_sha } : {}),
    ...(m.version ? { version: m.version } : {}),
    ...(m.url ? urlFields(m.url) : {}),
    ...(m.commits?.length ? { commits: m.commits.slice(0, COMMITS_MAX) } : {}),
    ...(m.note ? { note: m.note.slice(-NOTE_MAX) } : {}), ...(m.no_runner ? { no_runner: true } : {}),
    ...(m.dirty ? { dirty: m.dirty } : {}),
    ...(m.ship_pass_id ? { ship_pass_id: m.ship_pass_id } : {}),
    ...(m.ship_run ? { ship_run: m.ship_run } : {}),
    ...(machine ? { machine } : {}),
    ...(m.pushed_via ? { pushed_via: m.pushed_via } : {}),
    ...(adds ? { adds } : {}),
    ...(drops ? { drops } : {}),
    ...(m.changes_read_at != null ? { changes_read_at: m.changes_read_at } : {}),
    carries: m.carries ?? [],
    created_at: Math.min(m.started_at ?? m.at, m.at),
    ...(status === "live" ? { live_at: m.at } : {}),
    ...(status !== "running" ? { finished_at: m.at } : {}),
    updated_at: now,
  };
  const id = await ctx.db.insert("deploys", base);
  const row = (await ctx.db.get(id))!;
  if (status === "live") {
    const held = new Set(row.carries.map((c: Doc<"deploys">["carries"][number]) => String(c.task_id)));
    const carries = (await carriesForMarker(ctx, row, now)).filter((c) => !held.has(String(c.task_id)));
    if (carries.length) await ctx.db.patch(id, { carries: [...row.carries, ...carries] });
  }
  await stampEvent(ctx, m.event_id, shortId);
  await onDeployStatus(ctx, id, m.quiet);
  if (status === "live") await scheduleDroppedWork(ctx, deployDropper(row), drops ?? [], m.started_by);
  // A personal project's face is asked for by its deploys, whichever path records them (a run's end, a ship pass,
  // cast ship mark, a GitHub reader): the Deploys page never asks (repoIcons.ts). A no-op once drawn or recently asked.
  if (repository && m.workspace.startsWith("user:")) await performRequestRepoIcon(ctx, m.workspace.slice("user:".length) as Id<"users">, m.workspace, repository);
  return shortId;
}

const startedByArg = v.object({
  kind: v.union(v.literal("person"), v.literal("role"), v.literal("line"), v.literal("source"), v.literal("cli")),
  name: v.string(),
  user_id: v.optional(v.id("users")),
  role_id: v.optional(v.id("org_roles")),
});

/** noticeDroppedWork, run after the push's own transaction (scheduleDroppedWork). */
export const tellDroppedWork = internalMutation({
  args: {
    dropper: v.object({
      workspace: v.string(),
      target: v.string(),
      repository: v.optional(v.string()),
      machine: v.optional(v.string()),
      deploy: v.union(v.string(), v.null()),
      on: v.optional(v.union(v.string(), v.null())),
      exclude: v.string(),
    }),
    names: v.array(v.string()),
    by: v.optional(startedByArg),
  },
  handler: async (ctx, args) => noticeDroppedWork(ctx, args.dropper, args.names, args.by),
});

/**
 * A deploy that just went live or failed: a live one fills its range on main
 * (deployTargets.fillDeployRange), and either fires its trigger event
 * (deploy_live, deploy_failed) for the team's triggers.
 */
export async function onDeployStatus(ctx: any, id: Id<"deploys">, quiet?: true): Promise<void> {
  const d: Doc<"deploys"> | null = await ctx.db.get(id);
  // The Linux job is a step of its parent. Only the CLI release carries changes or files failures.
  if (!d || (d.status !== "live" && d.status !== "failed")) return;
  if (d.finalize_parent) {
    const cut = d.status === "failed" && await ctx.db.get(d.finalize_parent);
    if (cut && await sweepCut(ctx, cut, Date.now())) await onDeployStatus(ctx, cut._id);
    return;
  }
  if (d.status === "failed" && d.finalize_deploy) await fileCutFailure(ctx, d);
  if (d.status === "live") {
    await fillDeployRange(ctx, id);
    await closeSuperseded(ctx, d);
    // Runs that stopped at Deploy before a later deploy took their change live end at Live (deployCarries.completeLiveRuns).
    await ctx.scheduler.runAfter(0, internal.deployCarries.completeRunsOnLive, { deploy: id });
    // Sessions whose change it takes live everywhere it goes, however they shipped it, are retired (retireOnLive.ts).
    await ctx.scheduler.runAfter(0, internal.retireOnLive.retireSessionsOnLive, { deploy: id });
  }
  if (d.repository) await kickAutoDeploy(ctx, d.repository);
  if (quiet) return;
  const sha = d.sha ? ` at ${d.sha.slice(0, 7)}` : d.version ? ` ${d.version}` : "";
  const title = d.status === "live" ? `${d.short_id} live on ${d.target}${sha}` : `${d.short_id} to ${d.target}${sha} failed`;
  // The person who started a failed deploy hears it by text, if they paired a
  // phone and turned failed deploys on (off by default; lib/textRail).
  if (d.status === "failed" && d.started_by?.user_id) {
    await stageTextAlert(ctx, d.started_by.user_id, { kind: "deploy_failed", body: `Deploy ${title}.`, deploy_id: d._id });
    // Nobody pressed an automatic deploy, so nobody is watching it: the person it ran as hears it failed, and what
    // happens next (autoDeployTargetsCore holds a commit a deploy tried and failed, and sends one it never tried again).
    if (d.trigger === "schedule") {
      const why = deployNoteHeadline(d.note);
      const next = (await deployRan(ctx, d)) ? `${d.target} gets nothing new until a newer commit passes CI or someone deploys it` : `${d.no_runner ? "Nothing ran" : "It sent nothing"}, so an automatic pass sends it again within the hour`;
      await emitNotification(ctx, {
        event_type: "auto_deploy_failed",
        entity_type: "deploy",
        entity_id: d.short_id,
        link: `/deploys?deploy=${d.short_id}`,
        message: `${d.short_id}, the automatic deploy of ${d.target}${sha}, failed${why ? `: ${why}` : ""}. ${next}.`,
        recipient_ids: [d.started_by.user_id],
      });
    }
  }
  await scheduleTriggerMatch(ctx, {
    event_type: d.status === "live" ? DEPLOY_LIVE_EVENT : DEPLOY_FAILED_EVENT,
    ...(d.team_id ? { team_id: d.team_id } : {}),
    workspace: d.workspace,
    ...(d.repository ? { repository: d.repository } : {}),
    source: d.target,
    event_ref: { title, ...(d.url ? { url: d.url } : {}) },
  });
}

async function stampEvent(ctx: any, eventId: Id<"external_events"> | undefined, shortId: string): Promise<void> {
  if (!eventId) return;
  const e = await ctx.db.get(eventId);
  if (!e || e.meta?.deploy === shortId) return;
  await ctx.db.patch(eventId, { meta: { ...(e.meta ?? {}), deploy: shortId } });
}

// ── the line's deploy stage (DP2) ────────────────────────────────────────────

/**
 * The deploy stage of a project's line: the shipped fixes waiting to go out,
 * the deploy already on its way, and the profile's deploy path.
 */
export const stage = query({
  args: { project_id: v.string(), team_id: v.optional(v.id("teams")), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    const project = await readableProjectFor(ctx, userId, args.project_id, args.team_id);
    const workspace = await resolveWorkspaceKey(ctx, project);
    const now = Date.now();
    const { waiting, open } = await waitingFor(ctx, project, workspace, now);
    const links = linkReaderFor(ctx, userId);
    const tasks = new Map<string, any>();
    for (const m of waiting) tasks.set(m.task_id, await links.row("tasks", m.task_id));
    const profile: any = project.line_profile ?? null;
    return {
      project: { _id: String(project._id), short_id: project.short_id ?? null, title: project.title ?? null },
      deploy: profile?.deploy ?? null,
      device_id: profile?.device_id ?? null,
      root: profile?.root ?? null,
      waiting: waiting.map((m) => ({ ...m, task_short_id: tasks.get(m.task_id)?.short_id ?? null, task_title: tasks.get(m.task_id)?.title ?? null })),
      open: open ? await shapeView(ctx, open, links) : null,
      auto: await deployAutoOf(ctx, project, now),
      production: await targetBehind(ctx, workspace, profile?.deploy?.target),
    };
  },
});

/** Who asks for a deploy: a person (the Deploy button, the CLI) or the role the profile names (DP4). */
type DeployAsker =
  | { kind: "person"; userId: Id<"users">; cli: boolean }
  | { kind: "role"; role: Doc<"org_roles"> };

/**
 * Ask for one deploy that sends the project's waiting fixes together. The web
 * path also queues `line_deploy` on the machine that publishes the profile;
 * the CLI path (`here`) runs the command itself. `clientKey` is the store's
 * stub of the row, which the server row supersedes (lineDeploys altKey).
 */
export async function requestDeployCore(
  ctx: any,
  userId: Id<"users">,
  projectRef: string,
  opts: { repository?: string; api_token?: string; teamId?: Id<"teams">; here?: boolean; cli?: boolean; clientKey?: string; requestId?: string } = {},
): Promise<{ _id: string; short_id: string; carries: number }> {
  const project = await readableProjectFor(ctx, userId, projectRef, opts.teamId);
  return await askForDeploy(ctx, project, { kind: "person", userId, cli: !!opts.cli }, opts);
}

async function askForDeploy(
  ctx: any,
  project: Doc<"projects">,
  asker: DeployAsker,
  opts: { repository?: string; api_token?: string; here?: boolean; clientKey?: string; requestId?: string; now?: number } = {},
): Promise<{ _id: string; short_id: string; carries: number }> {
  const profile: any = project.line_profile ?? null;
  const deploy = profile?.deploy;
  if (!deploy?.command) throw new Error("This line has no deploy stage: add [line.deploy] command to .codecast/line.toml and publish it");
  const workspace = await resolveWorkspaceKey(ctx, project);
  const now = opts.now ?? Date.now();
  const { waiting, open } = await waitingFor(ctx, project, workspace, now);
  if (open) throw new Error(`${open.short_id} is already going out (${open.status}); wait for it to finish`);
  if (!waiting.length) throw new Error("No shipped fix is waiting to go out (cast line deploy shows how far production is behind main)");
  if (!opts.here && (!profile.device_id || !profile.root)) throw new Error("No machine publishes this flow's profile, so nothing can run its deploy path");

  const carries = waiting.map((m) => ({
    task_id: m.task_id as Id<"tasks">,
    ...(runIdOf(m.run_id) ? { run_id: runIdOf(m.run_id) } : {}),
    ...(m.decision_id ? { decision_id: m.decision_id as Id<"session_decisions"> } : {}),
    merge_sha: m.sha,
    merged_at: m.at,
    ...(m.pr_url ? { pr_url: m.pr_url } : {}),
    how: "sent" as const,
  }));
  if (opts.here && opts.repository === "codecast-sh/codecast" && normalizeDeployTarget(deploy.target) === "cli" && asker.kind === "person") {
    if (!project.team_id || workspace !== `team:${project.team_id}`) throw new Error("A CLI cut needs its team's project");
    const cut = await requestTargetDeployCore(ctx, asker.userId, { team_id: project.team_id, repository: opts.repository,
      target: "cli", here: true, cli: asker.cli, api_token: opts.api_token });
    await ctx.db.patch(cut._id as Id<"deploys">, { project_id: project._id, carries });
    return { _id: cut._id, short_id: cut.short_id, carries: carries.length };
  }
  const shortId = await nextShortId(ctx.db, DEPLOY_SHORT_ID_PREFIX);
  const startedBy = asker.kind === "role"
    ? { kind: "role" as const, name: `@${asker.role.handle}`, role_id: asker.role._id }
    : { kind: asker.cli ? "cli" as const : "person" as const, name: await personName(ctx, asker.userId), user_id: asker.userId };
  const id = await ctx.db.insert("deploys", {
    short_id: shortId,
    ...(opts.clientKey ? { client_key: opts.clientKey } : {}),
    workspace,
    ...(project.team_id ? { team_id: project.team_id } : {}),
    project_id: project._id,
    target: normalizeDeployTarget(deploy.target) ?? "deploy",
    status: "requested",
    trigger: asker.kind,
    started_by: startedBy,
    source: "line",
    event_ids: [],
    carries,
    created_at: now,
    updated_at: now,
  });
  if (!opts.here) {
    // A person's press runs on their own machine; the role's runs on the
    // machine of whoever published the profile, the checkout the path lives in.
    const runner = asker.kind === "person" ? asker.userId : (profile.publisher_user_id as Id<"users">);
    if (!(await runsForWorkspace(ctx, runner, workspace))) throw new Error("The machine that publishes this flow belongs to someone who left the team: publish the flow from a member's machine");
    try {
      await enqueueConfigCommand(ctx, runner, "line_deploy", JSON.stringify({ deploy: shortId, root: profile.root }), profile.device_id, opts.requestId);
    } catch (err) {
      throw new Error(`The deploy runs on the machine that publishes this flow, which is not yours: ask its owner, or run \`cast flow deploy --go\` there (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  return { _id: String(id), short_id: shortId, carries: waiting.length };
}

/** The role a profile's `[line.deploy] role` names, in the project's team (DP4). */
async function deployRoleOf(ctx: any, project: Doc<"projects">): Promise<Doc<"org_roles"> | null> {
  const deploy: any = (project as any).line_profile?.deploy;
  const handle = deploy?.trigger === "role" ? normalizeRoleHandle(deploy.role) : null;
  if (!handle) return null;
  return await liveRoleByHandle(ctx, project.team_id ? { team_id: project.team_id } : { scope_user_id: project.user_id }, handle);
}

/** What the role trigger reads on a project's stage: the role, whether it may deploy now, and why not. */
export type DeployAuto = { role: string; role_id: string | null; allowed: boolean; reason: string | null; used: number; limit: number | null };

async function deployAutoOf(ctx: any, project: Doc<"projects">, now: number): Promise<DeployAuto | null> {
  const deploy: any = (project as any).line_profile?.deploy;
  if (deploy?.trigger !== "role") return null;
  const role = await deployRoleOf(ctx, project);
  if (!role) return { role: normalizeRoleHandle(deploy.role) ?? "", role_id: null, allowed: false, reason: `no role @${normalizeRoleHandle(deploy.role)} in this team`, used: 0, limit: null };
  const a: DeployAllowance = deployAllowance(role, now);
  return { role: role.handle, role_id: String(role._id), allowed: a.allowed, reason: a.reason, used: a.used, limit: a.limit };
}

export type AutoDeployResult = { asked: Array<{ project_id: string; deploy: string; role: string }>; waiting: Array<{ project_id: string; why: string }> };

/**
 * The role trigger (DP4). For every project whose profile names
 * `trigger = "role"`, the role asks for a deploy when fixes wait, nothing is
 * going out, the newest waiting fix has settled (DEPLOY_SETTLE_MS) and its
 * deploy grant has room today. The ask counts against the grant's daily
 * limit and is told to the role in one line. A project the role cannot
 * deploy is reported with why and asks nobody.
 */
export async function autoDeployCore(ctx: any, now = Date.now()): Promise<AutoDeployResult> {
  const out: AutoDeployResult = { asked: [], waiting: [] };
  // Only a role holding a deploy grant can deploy, so the pass starts from those few and reads their teams' projects.
  const granted: Doc<"org_roles">[] = (await ctx.db.query("org_roles").collect()).filter((r: any) => r.status === "active" && deployGrantOf(r, now));
  const projects: Doc<"projects">[] = [];
  for (const team of new Set(granted.map((r) => r.team_id).filter(Boolean).map(String))) {
    const rows = await ctx.db.query("projects").withIndex("by_team_id", (q: any) => q.eq("team_id", team)).collect();
    projects.push(...rows.filter((p: any) => p.line_profile?.deploy?.trigger === "role" && p.line_profile?.deploy?.command));
  }
  for (const project of projects) {
    const projectId = String(project._id);
    const role = await deployRoleOf(ctx, project);
    if (!role) { out.waiting.push({ project_id: projectId, why: "no such role" }); continue; }
    const allowance = deployAllowance(role, now);
    const workspace = await resolveWorkspaceKey(ctx, project);
    const { waiting, open } = await waitingFor(ctx, project, workspace, now);
    if (open || !waiting.length) continue;
    if (!allowance.allowed) { out.waiting.push({ project_id: projectId, why: allowance.reason ?? "not allowed" }); continue; }
    const newest = Math.max(...waiting.map((m) => m.at));
    if (now - newest < DEPLOY_SETTLE_MS) { out.waiting.push({ project_id: projectId, why: "settling" }); continue; }
    // A failed deploy came back to the line as a problem: the role sends again once a newer fix lands (or a person presses Deploy).
    const last = (await workspaceDeploys(ctx, workspace, 20)).find((d) => inScope(d, projectId, null) && d.source === "line");
    if (last?.status === "failed" && newest <= last.created_at) { out.waiting.push({ project_id: projectId, why: `${last.short_id} failed; waiting for a new fix` }); continue; }
    let asked;
    try {
      asked = await askForDeploy(ctx, project, { kind: "role", role }, { now });
    } catch (err) {
      out.waiting.push({ project_id: projectId, why: err instanceof Error ? err.message : String(err) });
      continue;
    }
    const counters = countersFor(role, now);
    const used = (counters.deploys ?? 0) + 1;
    await ctx.db.patch(role._id, { counters: { ...counters, deploys: used }, updated_at: now });
    const target = normalizeDeployTarget((project as any).line_profile.deploy.target) ?? "deploy";
    await tellRole(ctx, role._id, {
      content: `[flow] I asked for ${asked.short_id}: ${asked.carries} shipped fix${asked.carries === 1 ? "" : "es"} of ${project.title ?? "the flow"} going out to ${target}, deploy ${used} of ${allowance.limit} today. Its steps run as the line's deploy stations; a step that fails comes back as a problem on the line.`,
      client_id: `line-deploy:${asked.short_id}`,
    });
    out.asked.push({ project_id: projectId, deploy: asked.short_id, role: role.handle });
  }
  return out;
}

export const autoDeploy = internalMutation({
  args: {},
  handler: async (ctx) => autoDeployCore(ctx),
});

export const request = mutation({
  args: {
    project_id: v.string(),
    team_id: v.optional(v.id("teams")),
    api_token: v.optional(v.string()),
    here: v.optional(v.boolean()),
    repository: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    return await requestDeployCore(ctx, userId, args.project_id, { teamId: args.team_id, here: args.here, cli: !!args.api_token, repository: args.repository, api_token: args.api_token });
  },
});

/** The deploy path's report: started (running, with its run's url), done (live, with the sha it put out) or failed.
 *  With no status, the runner's exit (lib/deployExitReport.ts); every older CLI sends a status. */
export const report = mutation({
  args: {
    api_token: v.optional(v.string()),
    deploy: v.string(),
    status: v.optional(v.union(v.literal("running"), v.literal("live"), v.literal("failed"), v.literal("cancelled"))),
    ...exitReportArgs,
    sha: v.optional(v.string()),
    previous_sha: v.optional(v.string()),
    url: v.optional(v.string()),
    note: v.optional(v.string()),
    commits: v.optional(v.array(v.object({ sha: v.string(), subject: v.string(), author: v.optional(v.string()), conversation_id: v.optional(v.id("conversations")) }))),
    // Files under the target's sources that went out uncommitted.
    dirty: v.optional(v.number()),
    // The line-deploy run carrying it (DP8), named once when the run begins.
    run_id: v.optional(v.string()),
    // The watch station's live report: the carried fixes are watched for this many days from now (DP8).
    watch_days: v.optional(v.number()),
    // The send step's command ran to an exit: the deploy tried its commit (deploySendHold.ts deployRan).
    sent: v.optional(v.boolean()),
    no_runner: v.optional(v.boolean()), // With `failed`: no GitHub runner took its run (the CLI's lineDeployLive.ts).
    // The reporting machine: an exit from one the Send moved off is not the deploy's (deploySenders.ts).
    device_id: v.optional(v.string()),
    // The reporting CLI waits for a rollback's waits_for before its command runs (lineDeployWait.ts).
    waits_honored: v.optional(v.boolean()),
    claims_publication: v.optional(v.boolean()),
    send_phase: v.optional(v.union(v.literal("preparing"), v.literal("publishing"))),
    // A machine's CLI is about to run this step's command. Under a standing pause a deploy (not a rollback) entering a
    // step is cancelled here instead, so one that was sending when the pause landed never goes on to roll out.
    entering: v.optional(v.union(v.literal("send"), v.literal("gate"), v.literal("rollout"))),
  },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    const d = await deployByRef(ctx, args.deploy);
    if (!d || !(await workspaceGrantsAccess(ctx, userId, d.workspace))) throw new Error(`No deploy ${args.deploy} you can read`);
    if (!(await mayReportDeploy(ctx, userId, d))) throw new Error(`${d.short_id} is sent by someone else: only its sender, its machine's owner or a team admin reports on it`);
    // A CLI that does not wait for waits_for would run the rollback's command at once, and the deploy before it could
    // then go live after the rollback: its first report is refused while that deploy can still push.
    if (args.status === "running" && d.status === "requested" && d.action === "rollback" && d.waits_for && !args.waits_honored) {
      const other = await deployByRef(ctx, d.waits_for);
      if (other && !deployCannotPush({ status: other.status, steps: await deployRunSteps(ctx, other) })) {
        throw new Error(`${d.short_id} waits for ${other.short_id}, which is still going out, and this machine's cast does not wait for it: update cast there (cast update), then roll back again`);
      }
    }
    if (staleSender(d, args)) return { short_id: d.short_id, status: d.status };
    const paired = !!(d.finalize_parent || d.finalize_deploy);
    if (paired && args.status === "failed" && !OPEN.has(d.status)) return { short_id: d.short_id, status: d.status, release_handled: true };
    if (d.finalize_deploy && args.status === "live") await closeCut(ctx, d, Date.now(), false);
    if (d.finalize_deploy && (args.status === "failed" || args.status === "cancelled" || (!args.status && args.exited))) {
      if (await closeCut(ctx, d, Date.now())) return { short_id: d.short_id, status: d.status, waiting_for: d.finalize_deploy };
      if (!args.status && d.status === "running") args.status = "failed";
    }
    if (args.status === undefined) {
      return await reportExit(ctx, d, args, { onStatus: onDeployStatus, stopRun: stopRunOfClosed, noteMax: NOTE_MAX });
    }
    const phase = await reportSendPhase(ctx, d, args);
    if (phase) return phase;
    const movedTo = args.status === "failed" && OPEN.has(d.status) ? await moveStoppedSend(ctx, d, args.note) : null;
    if (movedTo) return { short_id: d.short_id, status: "requested" as const, moved_to: movedTo };
    const now = Date.now();
    const patch: Partial<Doc<"deploys">> = { updated_at: now };
    // A run another deploy already carries (its own marker recorded it at the sha it shipped) stays that deploy's.
    const run = args.url ? actionsRunKey(args.url) : null;
    const taken = run ? (await deploysOfRun(ctx, run)).some((x) => String(x._id) !== String(d._id)) : false;
    if (args.url && !taken) Object.assign(patch, urlFields(args.url));
    if (args.sha && !d.sha) patch.sha = args.sha.toLowerCase();
    if (args.previous_sha && !d.previous_sha) patch.previous_sha = args.previous_sha.toLowerCase();
    if (args.commits?.length && !d.commits?.length) patch.commits = args.commits.slice(0, COMMITS_MAX);
    if (args.note) patch.note = args.note.slice(-NOTE_MAX);
    if (args.dirty && !d.dirty) patch.dirty = args.dirty;
    if (args.sent && !d.sent_at) patch.sent_at = now;
    const runId = args.run_id ? ctx.db.normalizeId("workflow_runs", args.run_id) : null;
    if (runId && !d.run_id) patch.run_id = runId;
    // A marker may have finished it already; a report never moves a deploy backwards (reportSettles).
    Object.assign(patch, reportSettles(d, args.status, now));
    if (args.no_runner && (patch.status ?? d.status) === "failed") patch.no_runner = true;
    // Record the actual runner's promise atomically with the first running report.
    // A subsequent legacy Send supersedes CI's promise before it can run its command.
    if (args.status === "running" && (d.status === "requested" || args.entering === "send") &&
        (!d.send_phase || d.send_phase === "checkout") && !d.sent_at) {
      patch.send_phase = args.claims_publication && d.device_id && reportingDevice(args) === d.device_id ? "checkout" : undefined;
    }
    if (args.entering) {
      patch.entered = args.entering;
      if (args.entering === "send" && d.repository === "codecast-sh/codecast" && d.target === "cli" && !d.send_deadline) patch.send_deadline = await sendDeadline(ctx, d, now);
      const pause = (patch.status ?? d.status) === "running" && d.action !== "rollback" ? await pauseOfMachineTarget(ctx, d) : null;
      if (pause) Object.assign(patch, { status: "cancelled", cancel: { by: pause.by.name, at: now, why: `production paused: ${pause.reason}` }, finished_at: now });
    }
    await ctx.db.patch(d._id, patch);
    if (patch.status && patch.status !== d.status) await onDeployStatus(ctx, d._id);
    if ((patch.status === "failed" || patch.status === "cancelled") && patch.status !== d.status) await stopRunOfClosed(ctx, { ...d, ...patch }, now);
    if (args.status === "live" && args.watch_days && (patch.status ?? d.status) === "live") {
      const live = patch.live_at ?? d.live_at ?? now;
      await watchFromLive(ctx, d, live, live + args.watch_days * DAY);
    }
    return { short_id: d.short_id, status: patch.status ?? d.status, ...(paired ? { release_handled: true } : {}) };
  },
});

/**
 * Repair (ct-86011): a fix whose line closed it Done at the merge started its watch then, before any deploy took it
 * live. Its watch runs from the live deploy that carried it instead (watchFromLive), for the problems named, and
 * `dry` lists what would move without writing. Run with packages/convex/run.sh.
 */
export const rewatchFromLive = internalMutation({
  args: { deploy: v.string(), tasks: v.array(v.string()), watch_days: v.number(), dry: v.optional(v.boolean()) },
  handler: async (ctx, args) => {
    const d = await deployByRef(ctx, args.deploy);
    if (!d || d.status !== "live" || !d.live_at) throw new Error(`${args.deploy} is not a live deploy`);
    const moved = await watchFromLive(ctx, d, d.live_at, d.live_at + args.watch_days * DAY, new Set(args.tasks), !!args.dry);
    return { deploy: d.short_id, live_at: d.live_at, dry: !!args.dry, moved };
  },
});

// ── reads ────────────────────────────────────────────────────────────────────

/** One deploy, whole: what went out, who started it, what happened after. */
export const get = query({
  args: { ref: v.string(), api_token: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, args.api_token);
    const ref = args.ref.trim();
    // A run's url, or its bare id (run ids are GitHub-wide): the deploy it carried that this viewer can read.
    const run = actionsRunKey(ref) ?? (/^\d{9,}$/.test(ref) ? ref : null);
    let d: Doc<"deploys"> | null = null;
    if (run) {
      const repository = normalizeRepository(/github\.com\/([^/\s]+\/[^/\s]+)\/actions\//i.exec(ref)?.[1] ?? "");
      for (const x of await deploysOfRun(ctx, run)) {
        if (!d && (!repository || !x.repository || x.repository === repository) && (await workspaceGrantsAccess(ctx, userId, x.workspace))) d = x;
      }
    } else {
      d = await deployByRef(ctx, ref);
      if (d && !(await workspaceGrantsAccess(ctx, userId, d.workspace))) d = null;
    }
    if (!d) return null;
    const around = (await workspaceDeploys(ctx, d.workspace)).filter((x) => x.target === d.target);
    const after = await afterFor(ctx, d.workspace, around.some((x) => String(x._id) === String(d._id)) ? around : [...around, d], Date.now());
    const events = [];
    for (const e of d.event_ids) {
      const row = await ctx.db.get(e);
      if (row) events.push({ _id: String(row._id), title: row.title, url: row.url ?? null, at: row.created_at, source: row.data?.source_name ?? row.source });
    }
    const project = d.project_id ? await ctx.db.get(d.project_id) : null;
    // A live deploy that is no longer what runs: the deploy that went live after it on its target.
    const wentLive = d.live_at ?? d.created_at;
    const replacer = d.status === "live"
      ? liveDeploys(around, { repository: d.repository }).filter((x) => (x.live_at ?? x.created_at) > wentLive || ((x.live_at ?? x.created_at) === wentLive && x._creationTime > d._creationTime)).at(-1)
      : undefined;
    return {
      ...(await shapeView(ctx, d, linkReaderFor(ctx, userId))),
      ...(d.finalize_deadline ? { finalize_deadline: d.finalize_deadline, publishing: d.send_phase === "publishing" } : {}),
      ...(d.output_tail ? { output_tail: d.output_tail } : {}),
      after: after.get(String(d._id)) ?? null,
      replaced_by: replacer ? { short_id: replacer.short_id, sha: replacer.sha ?? null, at: replacer.live_at ?? replacer.created_at, rollback: replacer.action === "rollback" } : null,
      events,
      project: project ? { _id: String(project._id), short_id: project.short_id ?? null, title: project.title ?? null } : null,
    };
  },
});

/** The deploys that carried a problem's fixes, newest first: what the problem and its decision link to. */
export const forTask = query({
  args: { task_id: v.id("tasks") },
  handler: async (ctx, args) => {
    const userId = await requireUserOrToken(ctx, undefined);
    const task = await ctx.db.get(args.task_id);
    if (!task) return [];
    const workspace = await resolveWorkspaceKey(ctx, task);
    if (!(await workspaceGrantsAccess(ctx, userId, workspace))) return [];
    const deploys = await workspaceDeploys(ctx, workspace);
    return deploys
      .filter((d) => d.carries.some((c) => String(c.task_id) === String(args.task_id)))
      .map((d) => ({ _id: String(d._id), short_id: d.short_id, target: d.target, status: d.status, sha: d.sha ?? null, at: d.live_at ?? d.created_at }));
  },
});

/**
 * A project's deploys over the history window, newest first, each with what
 * it carried and what happened after: the rows the Line page, a problem's
 * timeline and the charts read (store collection lineDeploys).
 */
export async function projectDeployViews(ctx: any, project: Doc<"projects">, repositories: ReadonlyArray<string>, since: number, links: LinkReader) {
  const workspace = await resolveWorkspaceKey(ctx, project);
  const repos = repositories.length ? new Set(repositories.map((r) => normalizeRepository(r))) : null;
  const all = (await workspaceDeploys(ctx, workspace)).filter((d) => (d.live_at ?? d.created_at) >= since || OPEN.has(d.status));
  const mine = all.filter((d) => inScope(d, String(project._id), repos));
  const after = await afterFor(ctx, workspace, mine, Date.now());
  const out = [];
  for (const d of mine) {
    // A list row counts the names a push added and dropped; the deploy itself (deploys.get) lists them.
    const { adds, drops, ...view } = await shapeView(ctx, d, links);
    // One row per deploy, whichever project's feed brought it: its own project when the line sent it, none when it
    // ships the whole workspace's code. The store scopes rows by `workspace` (lineDeploys workspaceScoped).
    out.push({ ...deployRowOf(d), ...view, adds_count: adds?.length ?? 0, drops_count: drops?.length ?? 0, workspace: d.workspace, after: after.get(String(d._id)) ?? null });
  }
  return out;
}
