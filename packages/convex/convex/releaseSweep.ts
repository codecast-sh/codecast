// The release sweep (pl-1146 piece 7): what needs acting on across a
// workspace's releases, in one read, so an hourly check is gated on there being
// a new one (`cast release sweep --new` as the routine's `state` precheck)
// and spends nothing on a quiet hour or on exceptions it already saw. Six kinds, each read the way the surface that owns
// it reads it:
//   - open run-stop incidents (flowStops.openFlowStopIncidents);
//   - deploy targets holding a commit merged longer ago than the target's
//     deadline (deployDeadlineMs) that it does not run yet;
//   - runs that failed in the last two hours outside any incident, not
//     cancelled, not since re-run, on a task still open, and the pipeline's to
//     answer for: a failure that is no stop (a crash, a timeout, a station
//     error no stop exit caught), or a stop at a shared exit still held. A stop
//     about the change itself (rejected, findings) is its own run's to act on;
//   - team machines online and still below a floor raised half an hour ago or
//     more (teamCliFloor.teamFleet), for a caller who may read the fleet;
//   - sessions whose change is live everywhere and that nothing keeps, yet are
//     still in the inbox (retireOnLive.liveRetireRefusal answers null), in a
//     workspace with the `retire_on_live` feature on;
//   - the live release of codecast's own CLI, when the workspace's floor is
//     still below it SOAK_MS on: a release is forced as it goes live
//     (deploys.md DP20), so this one was missed or the floor was lowered.
// Reads only. A public action runs each kind in queries of its own, so no kind
// spends another's read budget, and the heavy reads are cut finer still: a
// `commits` row carries its files' patches (tens of KB each on a busy repo),
// so the late commits are read a page per query, and each session judged for
// retirement is judged in a query of its own.

import { ConvexError, v } from "convex/values";
import { action, internalQuery, type ActionCtx } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { createWorkContext } from "./data";
import { parseWorkspaceKey } from "./lib/accessKeys";
import { canAccessConversation } from "./lib/access";
import { heldByIncident, isFlowStop, openFlowStopIncidents, standsForRun, stopStationOf, type FlowStopIncident } from "./flowStops";
import { commitBySha, commitTeamsOf, targetDeploys, targetRows } from "./deployTargetsState";
import { mayForceTeamFleet, teamFleet } from "./teamCliFloor";
import { liveRetireRefusal } from "./retireOnLive";
import { workspaceKeyHasFeature } from "./lib/teamFeatureGuard";
import { commitRowFiles, commitTouchesTarget, deployDeadlineMs, isLiveVersionBump } from "@codecast/shared/contracts/deployTargets";
import { CLI_RELEASE_REPOSITORY, DEPLOY_SHORT_ID_RE, liveDeployOf } from "@codecast/shared/contracts/deploys";
import { getSystemConfig, highestFloor } from "./systemConfig";
import { isBelowMinimum } from "@platform/flags";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Failed runs this recent are the sweep's; older ones were the last sweeps'. */
export const FAILED_RUN_WINDOW_MS = 2 * 60 * MINUTE;
/** A machine still below a floor this long after it was raised did not take it. */
export const LAGGARD_AFTER_MS = 30 * MINUTE;
/** Commits landed this recently are read for their sessions. */
export const RETIRE_WINDOW_MS = DAY;
const FAILED_RUNS_READ = 100;
/** Late commits counted per target, read LATE_PAGE to a query: a commit row is at most 1 MiB, so a page stays under 16. */
export const LATE_COMMITS_READ = 200;
export const LATE_PAGE = 10;
/** Newest landed commits read per repository for their sessions, LATE_PAGE to a query. */
export const RETIRE_COMMITS_READ = 40;
/** Unretired sessions one sweep lists; judged that many at a time. */
export const RETIRE_SESSIONS_MAX = 12;
/** Sessions judged for retirement in one sweep, each in a query of its own: each reads its commits, edits and
 *  liveness, and on a busy repository most are kept, so the listed ones can sit past the first few judged. */
export const RETIRE_JUDGMENTS_MAX = 40;
/** A target with no deploy open and none in a week is dormant (deployReach): it ships rarely and holds nothing up. */
const DORMANT_MS = 7 * DAY;
/** A live CLI release the floor has not reached after this long is listed to be forced by hand. */
export const SOAK_MS = 8 * 3600_000;

// What the sweep answers is an agent's input (`--new` puts it in the message that wakes the session checking), so it carries only
// what the server made or checked: ids, counts, shas, versions, times, enum states, and names that pass `safeName`.
// Never free text other people write (titles, stop reasons, device labels, people's names, update errors): the ids
// lead to them (cast task show, cast line deploy show, cast devices).
export type SweepIncident = { task_id: Id<"tasks">; short_id: string; status: string; runs: Array<{ run_id: Id<"workflow_runs">; task_short_id: string | null; change_short_id?: string | null; station: string | null; stopped_at: number }> };
export type LateTarget = { target: string; repository: string; commits: number; oldest_sha: string; waiting_since: number; deadline_ms: number; open: { short_id: string; status: string } | null };
/** `change_short_id`: the change it carries; a run with neither task nor change is resumed by its own id. */
export type FailedRun = { run_id: Id<"workflow_runs">; task_short_id: string | null; change_short_id?: string; flow: string; station: string | null; failed_at: number };
export type Laggard = { device: Id<"devices">; device_id: string | null; own: boolean; owner_id: Id<"users">; cli_version: string | null; floor: string; floor_set_at: number | null };
export type Unretired = { conversation_id: Id<"conversations">; short_id: string };
/** `floor`: the workspace's effective floor, null when none is set. */
export type Soaked = { short_id: string; version: string; live_at: number; floor: string | null };
export const SWEEP_KINDS = ["incidents", "late_targets", "failed_runs", "laggards", "unretired", "soaked"] as const;
export type SweepKind = (typeof SWEEP_KINDS)[number];
/** `failed_kinds`: the kinds whose read failed this time, each listed empty, so one kind's failure never fails the rest.
 *  `unretired_skipped`: the sessions whose retirement judgment failed this time, left out of `unretired`.
 *  `unretired_more` / `failed_runs_more`: the list stopped at its cap (or its judging budget) with more left unread.
 *  `laggards` is empty for a caller who may not read the team's fleet (mayForceTeamFleet). */
export type ReleaseSweep = {
  workspace: string; checked_at: number; incidents: SweepIncident[]; late_targets: LateTarget[]; failed_runs: FailedRun[]; laggards: Laggard[]; unretired: Unretired[]; soaked: Soaked[];
  unretired_skipped: number; unretired_more: boolean; failed_runs_more: boolean; failed_kinds: SweepKind[];
};

/** A name a sweep may carry (a target, repository, flow, station, device id): identifier characters only, else null. */
const safeName = (s: string | null | undefined): string | null => (s && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(s) ? s : null);
const WITHHELD = "(name withheld)";
const VERSION = /^\d+\.\d+\.\d+$/;
const version = (s: string | null | undefined): string | null => (s && VERSION.test(s) ? s : null);
const SHA = /^[0-9a-f]{7,40}$/;

/** Whether a failed run was stopped by a person or the system's own cancel, not by its pipeline. */
const isCancelled = (failReason: string | undefined) => /^cancell?ed\b/i.test(failReason ?? "");

/** A target that may be late: where its wait is measured from, and until when a commit merged is overdue. */
type LateStart = { target: string; repository: string; paths: string[]; unless: string[]; live_version: string | null; after: number; until: number; deadline_ms: number; open: LateTarget["open"] };
type LatePage = { late: Array<{ sha: string; main_at: number }>; read: number; cursor: string; done: boolean };

/** The team whose own main a page reads. A personal workspace's teams share no index, so there the repository's rows are read and the teams' kept. */
const teamOf = (workspace: string) => {
  const ws = parseWorkspaceKey(workspace);
  return ws?.type === "team" ? ws.teamId : null;
};

/** Each live, not dormant target, with its live deploy's place in main's order. Reads no commit past the live one. */
export const lateStarts = internalQuery({
  args: { workspace: v.string(), now: v.number() },
  handler: async (ctx, { workspace, now }): Promise<LateStart[]> => {
    const out: LateStart[] = [];
    for (const t of await targetRows(ctx, workspace)) {
      // A manifest-only job has no commits to fall behind, even after a GitHub cut.
      if (!commitTouchesTarget(t, null)) continue;
      const deploys: Doc<"deploys">[] = (await targetDeploys(ctx, workspace, t.name)).filter((d) => !d.repository || d.repository === t.repository);
      const open = deploys.find((d) => d.status === "requested" || d.status === "running") ?? null;
      if (!open && !deploys.some((d) => now - d.created_at < DORMANT_MS)) continue;
      const live = liveDeployOf(deploys);
      const from = live?.sha ? await commitBySha(ctx, workspace, t.repository, live.sha) : null;
      // No live deploy on main as codecast knows it: nothing to measure the wait from.
      if (from?.main_at == null) continue;
      // The target's own published `deadline`, else (a publish from an older cast) the default for its kind.
      const deadline = deployDeadlineMs(t, t.runs === "here" && t.policy === "press");
      out.push({ target: t.name, repository: t.repository, paths: t.paths, unless: t.unless ?? [], live_version: live?.version ?? null, after: from.main_at, until: now - deadline, deadline_ms: deadline, open: open ? { short_id: open.short_id, status: open.status } : null });
    }
    return out;
  },
});

/** One page of the workspace's commits merged after a target's live one and before its deadline, oldest first: those touching its
 *  paths, less the release's own version bump for the version live there (isLiveVersionBump, as the targets view's queue). */
export const lateCommitsPage = internalQuery({
  args: { workspace: v.string(), target: v.string(), repository: v.string(), paths: v.array(v.string()), unless: v.array(v.string()), live_version: v.union(v.string(), v.null()), after: v.number(), until: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, a): Promise<LatePage> => {
    const team = teamOf(a.workspace);
    const page = await (team
      ? ctx.db.query("commits").withIndex("by_team_repository_main", (q) => q.eq("team_id", team).eq("repository", a.repository).gt("main_at", a.after).lte("main_at", a.until))
      : ctx.db.query("commits").withIndex("by_repository_main", (q) => q.eq("repository", a.repository).gt("main_at", a.after).lte("main_at", a.until)))
      .paginate({ cursor: a.cursor, numItems: LATE_PAGE });
    const t = { name: a.target, paths: a.paths, unless: a.unless };
    const teams = await commitTeamsOf(ctx, a.workspace);
    // Filtered after the page is cut, so a page never reads more than its rows.
    const late = page.page
      .filter((c) => {
        if (!teams.has(String(c.team_id))) return false;
        const files = commitRowFiles(c);
        return commitTouchesTarget(t, files) && !isLiveVersionBump(t, { subject: c.message, files }, a.live_version);
      })
      .map((c) => ({ sha: c.sha, main_at: c.main_at! }));
    return { late, read: page.page.length, cursor: page.continueCursor, done: page.isDone };
  },
});

async function lateTargets(ctx: ActionCtx, workspace: string, now: number): Promise<LateTarget[]> {
  const starts: LateStart[] = await ctx.runQuery(internal.releaseSweep.lateStarts, { workspace, now });
  return (await Promise.all(starts.map(async (s): Promise<LateTarget | null> => {
    const late: LatePage["late"] = [];
    let cursor: string | null = null;
    for (let read = 0; read < LATE_COMMITS_READ;) {
      const page: LatePage = await ctx.runQuery(internal.releaseSweep.lateCommitsPage, { workspace, target: s.target, repository: s.repository, paths: s.paths, unless: s.unless, live_version: s.live_version, after: s.after, until: s.until, cursor });
      late.push(...page.late);
      read += page.read;
      if (page.done) break;
      cursor = page.cursor;
    }
    if (!late.length) return null;
    const oldest = late[0].sha.toLowerCase();
    return { target: safeName(s.target) ?? WITHHELD, repository: safeName(s.repository) ?? WITHHELD, commits: late.length, oldest_sha: SHA.test(oldest) ? oldest : "", waiting_since: late[0].main_at, deadline_ms: s.deadline_ms, open: s.open };
  }))).filter((t): t is LateTarget => t !== null);
}

/** The failed runs, and whether the read stopped at its cap with more failed runs in the window unread. */
async function failedRuns(ctx: any, workspace: string, now: number): Promise<{ rows: FailedRun[]; more: boolean }> {
  const rows: Doc<"workflow_runs">[] = await ctx.db
    .query("workflow_runs")
    .withIndex("by_workspace_status_updated", (q: any) => q.eq("workspace", workspace).eq("status", "failed").gt("updated_at", now - FAILED_RUN_WINDOW_MS))
    .order("desc")
    .take(FAILED_RUNS_READ + 1);
  const out: FailedRun[] = [];
  for (const run of rows.slice(0, FAILED_RUNS_READ)) {
    // A queued resume is already acted on; a run with no task and no change is its own person's.
    if (run.resume_queued || !(run.task_id || run.change_id) || isCancelled(run.fail_reason)) continue;
    // An open incident's runs are listed under it, while it still stops them; a stale mark hides nothing.
    if (await heldByIncident(ctx, run)) continue;
    // A stop is the sweep's only at a shared exit (its fingerprint), held while no second change shares it.
    if (isFlowStop(run.fail_reason) && !run.stop_fingerprint) continue;
    // A later run of the same change (or task) is the re-run, and a closed one needs none: this one is history.
    if (!(await standsForRun(ctx, run))) continue;
    const task: Doc<"tasks"> | null = run.task_id ? await ctx.db.get(run.task_id) : null;
    const change: Doc<"code_changes"> | null = run.change_id ? await ctx.db.get(run.change_id) : null;
    const wf: Doc<"workflows"> | null = run.workflow_id ? await ctx.db.get(run.workflow_id) : null;
    out.push({
      run_id: run._id,
      task_short_id: task?.short_id ?? null,
      ...(change ? { change_short_id: change.short_id } : {}),
      flow: safeName(wf?.name ?? run.workflow_name) ?? "flow",
      // The stop's words are free text (CI and model output): the run's page holds them.
      station: safeName(run.stop_station ?? stopStationOf(run.node_statuses, run.current_node_id ?? "", wf?.nodes ?? [])),
      failed_at: run.updated_at,
    });
  }
  return { rows: out, more: rows.length > FAILED_RUNS_READ };
}

/** The team's machines below a floor: its fleet, so only for whoever may read it (teamCliFloor.mayForceTeamFleet, as
 *  the fleet query asks); anyone else is shown none. */
async function laggards(ctx: any, workspace: string, viewer: Id<"users">, now: number): Promise<Laggard[]> {
  const ws = parseWorkspaceKey(workspace);
  if (ws?.type !== "team") return [];
  const team: Doc<"teams"> | null = await ctx.db.get(ws.teamId);
  if (!team || !(await mayForceTeamFleet(ctx, viewer, team._id))) return [];
  const global = await ctx.db.query("system_config").withIndex("by_key", (q: any) => q.eq("key", "min_cli_version")).unique();
  // A floor with no time (set before it was kept) counts as raised long ago.
  const floors = [
    ...(global?.value ? [{ version: global.value as string, at: (global.updated_at as number | undefined) ?? null }] : []),
    ...(team.min_cli_version ? [{ version: team.min_cli_version, at: team.min_cli_version_at ?? null }] : []),
  ].filter((f) => version(f.version) && (f.at == null || now - f.at >= LAGGARD_AFTER_MS));
  const byDevice = new Map<string, Laggard>();
  for (const f of floors) {
    for (const d of (await teamFleet(ctx, team, f.version, now)).lagging) {
      const seen = byDevice.get(String(d.id));
      if (seen && !isBelowMinimum(seen.floor, f.version)) continue;
      // Named by its row and the id its daemon reports (when it is an id), never by its label or its owner's name.
      byDevice.set(String(d.id), { device: d.id, device_id: safeName(d.device_id), own: String(d.user_id) === String(viewer), owner_id: d.user_id, cli_version: version(d.cli_version), floor: f.version, floor_set_at: f.at });
    }
  }
  return [...byDevice.values()];
}

type RetirePage = { sessions: Id<"conversations">[]; read: number; cursor: string; done: boolean };

/**
 * One page of a repository's newest landed commits, newest first: the sessions behind them that the viewer may read
 * and that are still in the inbox. Paged like lateCommitsPage, since a commit row carries its patches.
 */
export const retireCandidates = internalQuery({
  args: { workspace: v.string(), repository: v.string(), viewer: v.id("users"), now: v.number(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { workspace, repository, viewer, now, cursor }): Promise<RetirePage> => {
    const team = teamOf(workspace);
    const since = now - RETIRE_WINDOW_MS;
    const page = await (team
      ? ctx.db.query("commits").withIndex("by_team_repository_main", (q) => q.eq("team_id", team).eq("repository", repository).gt("main_at", since))
      : ctx.db.query("commits").withIndex("by_repository_main", (q) => q.eq("repository", repository).gt("main_at", since)))
      .order("desc")
      .paginate({ cursor, numItems: LATE_PAGE });
    const sessions: Id<"conversations">[] = [];
    for (const id of new Set(page.page.flatMap((c) => (c.conversation_id ? [c.conversation_id] : [])))) {
      const conv: Doc<"conversations"> | null = await ctx.db.get(id);
      // Retired already: the common case, judged for nothing.
      if (!conv || conv.inbox_killed_at) continue;
      if (await canAccessConversation(ctx, viewer, conv as any)) sessions.push(id);
    }
    return { sessions, read: page.page.length, cursor: page.continueCursor, done: page.isDone };
  },
});

/** The sessions behind one repository's RETIRE_COMMITS_READ newest landed commits, a page per query. */
async function retireCandidatesOf(ctx: ActionCtx, workspace: string, repository: string, viewer: Id<"users">, now: number): Promise<Id<"conversations">[]> {
  const out: Id<"conversations">[] = [];
  let cursor: string | null = null;
  for (let read = 0; read < RETIRE_COMMITS_READ;) {
    const page: RetirePage = await ctx.runQuery(internal.releaseSweep.retireCandidates, { workspace, repository, viewer, now, cursor });
    out.push(...page.sessions);
    read += page.read;
    if (page.done) break;
    cursor = page.cursor;
  }
  return out;
}

/** One session judged for retirement: listed when its change is live everywhere and nothing keeps it. */
export const retireJudge = internalQuery({
  args: { workspace: v.string(), conversation_id: v.id("conversations"), now: v.number() },
  handler: async (ctx, { workspace, conversation_id, now }): Promise<Unretired | null> => {
    const conv: Doc<"conversations"> | null = await ctx.db.get(conversation_id);
    if (!conv || (await liveRetireRefusal(ctx, conv, now, { workspace })) !== null) return null;
    return { conversation_id: conv._id, short_id: safeName(conv.short_id) ?? String(conv._id) };
  },
});

/** The unretired sessions, how many could not be judged, and whether more may be past the list: candidates are judged
 *  in order, RETIRE_SESSIONS_MAX at a time, until that many are listed or RETIRE_JUDGMENTS_MAX were judged. One
 *  session's failed judgment (a read past a limit) drops that session alone, never the kind. */
async function unretired(ctx: ActionCtx, scope: SweepScope, now: number): Promise<{ rows: Unretired[]; skipped: number; more: boolean }> {
  const byRepo: Id<"conversations">[][] = await Promise.all(scope.repositories.map((repository) => retireCandidatesOf(ctx, scope.workspace, repository, scope.viewer, now)));
  const sessions = [...new Set(byRepo.flat())];
  const rows: Unretired[] = [];
  let skipped = 0;
  let next = 0;
  while (rows.length < RETIRE_SESSIONS_MAX && next < Math.min(sessions.length, RETIRE_JUDGMENTS_MAX)) {
    const batch = sessions.slice(next, Math.min(next + RETIRE_SESSIONS_MAX, RETIRE_JUDGMENTS_MAX));
    next += batch.length;
    const judged = await Promise.allSettled(batch.map((conversation_id): Promise<Unretired | null> => ctx.runQuery(internal.releaseSweep.retireJudge, { workspace: scope.workspace, conversation_id, now })));
    judged.forEach((j, i) => {
      if (j.status === "fulfilled") {
        if (j.value) rows.push(j.value);
        return;
      }
      skipped++;
      console.error(`[releaseSweep.sweep] ${batch[i]} not judged: ${j.reason instanceof Error ? j.reason.message : String(j.reason)}`);
    });
  }
  // More: a listed session cut at the cap, or candidates left unjudged.
  return { rows: rows.slice(0, RETIRE_SESSIONS_MAX), skipped, more: rows.length > RETIRE_SESSIONS_MAX || next < sessions.length };
}

/** Who sweeps which workspace, the repositories its targets name, and whether it retires sessions on live at all. */
type SweepScope = { workspace: string; viewer: Id<"users">; repositories: string[]; retires: boolean };
// `from_session` is accepted from running CLIs and ignored: a session's role grants nothing here.
const scopeArgs = { api_token: v.string(), workspace: v.optional(v.union(v.literal("personal"), v.literal("team"))), team_id: v.optional(v.id("teams")), from_session: v.optional(v.string()) };

export const scope = internalQuery({
  args: scopeArgs,
  handler: async (ctx, args): Promise<SweepScope> => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) throw new ConvexError("Unauthorized");
    const { db } = await createWorkContext(ctx, { userId: auth.userId, workspace: args.workspace, team_id: args.team_id });
    return {
      workspace: db.workspaceKey,
      viewer: auth.userId,
      repositories: [...new Set((await targetRows(ctx, db.workspaceKey)).map((t) => t.repository))],
      retires: await workspaceKeyHasFeature(ctx, db.workspaceKey, "retire_on_live"),
    };
  },
});

/** Open incidents without their titles (stop text: CI and model output a change's author can steer). */
export const incidents = internalQuery({
  args: { workspace: v.string() },
  handler: async (ctx, { workspace }): Promise<SweepIncident[]> =>
    (await openFlowStopIncidents(ctx, workspace)).map((i: FlowStopIncident) => ({
      task_id: i.task_id, short_id: i.short_id, status: i.status,
      runs: i.runs.map((r) => ({ run_id: r.run_id, task_short_id: r.task_short_id, ...(r.change_short_id ? { change_short_id: r.change_short_id } : {}), station: safeName(r.station), stopped_at: r.stopped_at })),
    })),
});

export const failedRunsOf = internalQuery({
  args: { workspace: v.string(), now: v.number() },
  handler: async (ctx, { workspace, now }): Promise<{ rows: FailedRun[]; more: boolean }> => await failedRuns(ctx, workspace, now),
});

export const laggardsOf = internalQuery({
  args: { workspace: v.string(), viewer: v.id("users"), now: v.number() },
  handler: async (ctx, { workspace, viewer, now }): Promise<Laggard[]> => await laggards(ctx, workspace, viewer, now),
});

/** The live release of codecast's own CLI, at most one, once it has been live SOAK_MS and the workspace's floor is
 *  still below it: someone who holds the floor raises it with `cast force-update` (releaseFinish.ts). */
export const soakedOf = internalQuery({
  args: { workspace: v.string(), now: v.number() },
  handler: async (ctx, { workspace, now }): Promise<Soaked[]> => {
    // Another repository's `cli` target is no release of codecast's CLI.
    const live = liveDeployOf((await targetDeploys(ctx, workspace, "cli")).filter((d) => d.repository?.toLowerCase() === CLI_RELEASE_REPOSITORY));
    const release = version(live?.version);
    const liveAt = live?.live_at ?? live?.created_at;
    // A rollback is live: no release stands to hold machines to until its fix forward goes out and soaks.
    if (!live || !release || live.action === "rollback" || liveAt == null || now - liveAt < SOAK_MS || !DEPLOY_SHORT_ID_RE.test(live.short_id)) return [];
    const ws = parseWorkspaceKey(workspace);
    const team: Doc<"teams"> | null = ws?.type === "team" ? await ctx.db.get(ws.teamId) : null;
    const floor = highestFloor([await getSystemConfig(ctx, "min_cli_version"), team?.min_cli_version]);
    if (floor && !isBelowMinimum(floor, release)) return [];
    return [{ short_id: live.short_id, version: release, live_at: liveAt, floor: version(floor) }];
  },
});

export const sweep = action({
  args: scopeArgs,
  handler: async (ctx, args): Promise<ReleaseSweep> => {
    const now = Date.now();
    const s: SweepScope = await ctx.runQuery(internal.releaseSweep.scope, args);
    const failed = new Set<SweepKind>();
    let unretiredSkipped = 0;
    let unretiredMore = false;
    let failedRunsMore = false;
    // Each kind on its own: one that fails (a read past a limit) is listed empty and named, the others still answer.
    const kind = async <T>(name: SweepKind, read: () => Promise<T[]>): Promise<T[]> => {
      try {
        return await read();
      } catch (e) {
        console.error(`[releaseSweep.sweep] ${name} failed: ${e instanceof Error ? e.message : String(e)}`);
        failed.add(name);
        return [];
      }
    };
    const [incidents, late_targets, failed_runs, laggards, unretiredRows, soaked] = await Promise.all([
      kind("incidents", (): Promise<SweepIncident[]> => ctx.runQuery(internal.releaseSweep.incidents, { workspace: s.workspace })),
      kind("late_targets", () => lateTargets(ctx, s.workspace, now)),
      kind("failed_runs", async () => {
        const { rows, more }: { rows: FailedRun[]; more: boolean } = await ctx.runQuery(internal.releaseSweep.failedRunsOf, { workspace: s.workspace, now });
        failedRunsMore = more;
        return rows;
      }),
      kind("laggards", (): Promise<Laggard[]> => ctx.runQuery(internal.releaseSweep.laggardsOf, { workspace: s.workspace, viewer: s.viewer, now })),
      kind("unretired", async () => {
        // With retire on live off, a live, finished session in the inbox is the expected state, not an exception.
        if (!s.retires) return [];
        const { rows, skipped, more } = await unretired(ctx, s, now);
        unretiredSkipped = skipped;
        unretiredMore = more;
        return rows;
      }),
      kind("soaked", (): Promise<Soaked[]> => ctx.runQuery(internal.releaseSweep.soakedOf, { workspace: s.workspace, now })),
    ]);
    return {
      workspace: s.workspace, checked_at: now, incidents, late_targets, failed_runs, laggards, unretired: unretiredRows, soaked,
      unretired_skipped: unretiredSkipped, unretired_more: unretiredMore, failed_runs_more: failedRunsMore, failed_kinds: SWEEP_KINDS.filter((k) => failed.has(k)),
    };
  },
});
