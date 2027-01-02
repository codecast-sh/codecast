// Run-stop incidents. A run its flow stopped (a stop exit, `fail_reason`
// "Stopped: ...") records the station to resume it at. A stop at an exit the
// flow marks `shared` (the pipeline every change goes through: main red, CI
// that never reports, a deploy that failed) also records a fingerprint, keyed
// by the repository and the breakage the exit names (`shared="main_red"`), and
// files a flowstop signal, held while it is the only change
// stopped that way. Once held or attached stops come from runs of two
// different open changes (two tasks, for runs with no change), each its
// change's newest run and stopped within a day, their cause is an incident: it
// goes to the owner of the change that caused it, every run it holds is marked with it, and
// each run's task, when it has one, waits on it. Ground and the line
// leave it alone (holdsFlowStop). When it closes, each of those runs still
// stopped by it, and not replaced by a newer run of its task, resumes at its
// station: queued where a line carries out the queue, else at once on its
// machine, unless that machine is away or its pull request was closed.
// A stop that says something about the change itself (a rejection, findings, a
// conflict) is never an incident, however alike its words read across changes.
import { ConvexError, v } from "convex/values";
import { internalMutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { verifyApiToken } from "./apiTokens";
import { createDataContext, createWorkContext } from "./data";
import { parseWorkspaceKey, workspaceGrantsAccess } from "./lib/accessKeys";
import { isSameWorkspace } from "./lib/access";
import { ownerOfCommit, ownerOfRun, tellOwnerSession, type ChangeOwner } from "./lib/changeOwners";
import { MAX_BRIEFED_CANDIDATES } from "./lib/mainRedBrief";
import { bySystem, recordTaskChange } from "./lib/taskHistory";
import { patchTask } from "./lib/taskWrite";
import { commitBySha } from "./deployTargetsState";
import { emitNotification } from "./notificationRouter";
import { workspaceKeyHasFeature } from "./lib/teamFeatureGuard";
import { siteUrl } from "./lib/siteUrl";
import { runWorkflowOf } from "./lib/runGraph";
import { openUpstream, taskByRef } from "./lib/taskGraph";
import { commitSignal, heldSignals, moveProblemSignals, normalizeSignal, openCauseOfHeld } from "./signals";
import { addDepCore, insertTaskComment, subscribeUser } from "./tasks";
import { worksOf } from "./lib/changeKey";
import { standsForChange } from "./lib/changeGate";
import { noteOnRun, runRefOf } from "./lib/runNotes";
import { DEVICE_ONLINE_MS } from "./deviceRouting";
import { runMachine } from "./lib/runMachine";
import { resumeFailedRunCore } from "./failedRunResume";
import { scheduleFailedTell } from "./runStopTell";
import { TASK_STATUS_CATEGORIES, isTerminalTaskStatus } from "@codecast/shared/tasks";
import { FLOW_STOP_SOURCE, flowStopFingerprint, holdsFlowStop } from "@codecast/shared/contracts/signalFingerprint";
import { deviceDisplayName, extractRepoFromRemoteUrl, normalizeRepository } from "@codecast/shared/contracts";
import { machineDeathOf } from "@codecast/shared/contracts/lineWords";

const STOP_PREFIX = "Stopped: ";
/** The breakage name a flow's red-main exit gives (`shared="main_red"`): the one whose culprit codecast judges (mainRed.ts). */
const MAIN_RED = "main_red";
/** Open culprits of a red main read for one an incident can go to. */
const OPEN_REDS_READ = 5;
/** @release roles one reconciliation reads, and the tasks of one of them read at once. */
const RELEASE_ROLES_READ = 200;
const HELD_PAGE = 50;
/** The newest signals of one cause read to find the runs it holds. */
const CAUSE_SIGNALS_READ = 200;
/** The newest flowstop signals of a workspace read to find its open incidents. */
const WORKSPACE_STOPS_READ = 500;
/** The runs one incident marks, read at once. */
const INCIDENT_RUNS_READ = 200;
/** The stop text an incident's title carries; a station's whole output (main's CI log) belongs in its detail. */
const STOP_TITLE_CHARS = 200;
/** A breakage name an incident's title may carry: the parser's `shared="main_red"`, or an exit's id. Checked here, since a graph is what a client pushed. */
const BREAKAGE_NAME = /^[A-Za-z0-9_]{1,64}$/;
/**
 * How long a stop no incident holds yet counts toward one. A broken shared
 * pipeline stops the next changes through it within hours; a day still spans a
 * night with no changes running, and an older stop says nothing about now.
 */
export const LIVE_STOP_MS = 24 * 60 * 60_000;

/** A run that ended at a stop exit of its graph (runner.ts), not one cancelled or crashed. */
export const isFlowStop = (failReason: string | undefined): boolean => !!failReason?.startsWith(STOP_PREFIX);

export type WithScheduler = { db: any; scheduler: { runAfter: (delayMs: number, fn: any, args: any) => Promise<unknown> } };

/** What a run's failure sets going, each in its own transaction: a stop exit files the stop, which may make an
 *  incident of it (recordStop), and a run its machine killed resumes itself where it died (machineDeaths.ts). */
export async function followUpFailure(ctx: WithScheduler, runId: Id<"workflow_runs">, reason: string | undefined): Promise<void> {
  const at = Date.now();
  await scheduleFailedTell(ctx, runId, at);
  if (isFlowStop(reason)) await ctx.scheduler.runAfter(0, internal.flowStops.recordStop, { run_id: runId });
  await ctx.scheduler.runAfter(0, internal.owedChanges.note, { run_id: runId, at });
  if (machineDeathOf(reason)) await ctx.scheduler.runAfter(0, internal.machineDeaths.noteMachineDeath, { run_id: runId });
}

type StationRow = { node_id: string; status: string; outcome?: string; completed_at?: number };
/** What a stop reads of the run's graph (cli graphPayload.ts); a graph pushed before these were sent has none. */
type StopNode = { id: string; type?: string; shared?: boolean | string; resume?: string; segment?: string; segment_exit?: string; fold?: boolean };

const latest = <N extends StationRow>(rows: N[]): N | undefined =>
  rows.reduce<N | undefined>((best, n) => (!best || (n.completed_at ?? 0) >= (best.completed_at ?? 0) ? n : best), undefined);

/**
 * Where a run stopped, read against its graph. `sharedExit`: the exit it ended
 * at when that is marked shared, else (a flow that routes every segment stop to
 * one generic exit, as Union's `stopped`) the segment exit step it left by when
 * that is; null for a stop about the change itself. `breakage`: what that exit
 * names (`shared="main_red"`), else (`shared=true`) its own id. `station`:
 * where a resume starts, the station that exit (or that step) names in
 * `resume`, else the station that failed last, never the end, a
 * segment's exit step (it only echoes the exit and fails again), an exit, a
 * fan-in or a bookkeeping station, nor one the run's end closed; else the
 * segment the stop came out of, from its entry; else the station it reached
 * last; else the end itself.
 */
export function stopOf(rows: ReadonlyArray<StationRow>, endNodeId: string, graph: ReadonlyArray<StopNode> = []): { station: string; sharedExit: string | null; breakage: string | null } {
  const byId = new Map(graph.map((n) => [n.id, n]));
  const end = byId.get(endNodeId);
  const visited = rows.filter((n) => n.node_id !== endNodeId);
  // A station still running when the run ended is closed as failed with outcome "stopped" (lib/runEnd.ts): it did not fail.
  const failed = visited.filter((n) => n.status === "failed" && n.outcome !== "stopped");
  // A resume keeps the failed rows of the stop before it, so an exit step counts only when it is the last station the
  // run reached before its end: an older one says nothing about a later stop through another station.
  const exitStep = latest(failed.filter((n) => byId.get(n.node_id)?.segment_exit === "stop"));
  const lastReached = latest(visited.filter((n) => n.outcome !== "stopped"));
  const via = end?.type === "exit" && exitStep && exitStep === lastReached ? byId.get(exitStep.node_id) : undefined;
  const resumable = (n: StationRow) => {
    const g = byId.get(n.node_id);
    return !g || (!g.segment_exit && g.type !== "exit" && g.type !== "parallel_fanin" && !g.fold);
  };
  const station = end?.resume ?? via?.resume ?? latest(failed.filter(resumable))?.node_id ?? via?.segment ?? end?.segment ?? latest(visited.filter(resumable))?.node_id ?? endNodeId;
  const exit = end?.shared ? end : via?.shared ? via : null;
  return { station, sharedExit: exit?.id ?? null, breakage: exit ? (typeof exit.shared === "string" ? exit.shared : exit.id) : null };
}

/** The station a stop resumes at (stopOf); `cast release sweep` names it for a run that recorded none. */
export const stopStationOf = (rows: ReadonlyArray<StationRow>, endNodeId: string, graph: ReadonlyArray<StopNode> = []): string => stopOf(rows, endNodeId, graph).station;

const runPath = (runId: Id<"workflow_runs">) => `/workflows/runs/${runId}`;

/** The run a flowstop signal is about: its evidence is the run's page. */
function runIdOfSignal(ctx: { db: any }, row: Doc<"signals">): Id<"workflow_runs"> | null {
  const m = row.evidence_url?.match(/\/workflows\/runs\/([^/?#]+)$/);
  return m ? ctx.db.normalizeId("workflow_runs", m[1]) : null;
}

/** The GitHub repository a run works in: its pull request's, else its sessions' remote. */
async function repositoryOfRun(ctx: { db: any }, run: Doc<"workflow_runs">): Promise<string | null> {
  if (run.pr?.repository) return run.pr.repository;
  for (const id of [run.spawner_conversation_id, run.primary_conversation_id]) {
    const conv = id ? await ctx.db.get(id) : null;
    const repo = extractRepoFromRemoteUrl(conv?.git_remote_url);
    if (repo) return repo;
  }
  return null;
}

/** A run's stop, recorded and filed; scheduled by workflow_runs.updateProgress so nothing here can fail the runner's report. */
export const recordStop = internalMutation({
  args: { run_id: v.id("workflow_runs") },
  handler: async (ctx, args) => {
    await recordRunStop(ctx, args.run_id, Date.now());
  },
});

export async function recordRunStop(ctx: any, runId: Id<"workflow_runs">, now: number): Promise<Id<"tasks"> | null> {
  const run: Doc<"workflow_runs"> | null = await ctx.db.get(runId);
  if (!run || run.status !== "failed" || !isFlowStop(run.fail_reason)) return null;
  const ws = parseWorkspaceKey(run.workspace);
  if (!ws) return null;
  const wf: Doc<"workflows"> | null = await runWorkflowOf(ctx, run);
  const nodes = (wf?.nodes ?? []) as Array<StopNode & { label?: string }>;
  const { station, sharedExit, breakage } = stopOf(run.node_statuses, run.current_node_id ?? "", nodes);
  const reason = run.fail_reason!.slice(STOP_PREFIX.length).trim();
  // Only a stop of the shared pipeline is keyed, by the breakage its exit names, never by the flow: every flow
  // composing one segment, and every exit meaning one breakage, meet in one cause. A stop about this change keeps no
  // key a later stop could match.
  // A run with no repository has no key either: one keyed by its breakage alone would meet every repository's.
  const repository = breakage ? await repositoryOfRun(ctx, run) : null;
  const fingerprint = breakage && repository ? flowStopFingerprint(repository, breakage) : undefined;
  await ctx.db.patch(run._id, { stop_station: station, stop_fingerprint: fingerprint });
  if (!fingerprint) return null;

  const db = await createDataContext(ctx, ws.type === "team" ? { userId: run.user_id, workspace: "team", team_id: ws.teamId } : { userId: run.user_id, workspace: "personal" });
  if (db.workspaceKey !== run.workspace) return null;
  // Named for where it stopped (the shared exit), not where it resumes; the full stop text stays in the detail.
  const exitLabel = nodes.find((n) => n.id === sharedExit)?.label || sharedExit!;
  const stopText = reason.replace(/\s+/g, " ");
  const signal = normalizeSignal({
    source: FLOW_STOP_SOURCE,
    kind: "flowstop",
    fingerprint,
    title: stopText ? `${exitLabel}: ${stopText.length > STOP_TITLE_CHARS ? `${stopText.slice(0, STOP_TITLE_CHARS - 1)}…` : stopText}` : exitLabel,
    detail_md: reason,
    evidence_url: `${siteUrl()}${runPath(run._id)}`,
    subject: station,
    observed_at: now,
  });
  // No judge: a stop joins only the cause holding its exact fingerprint, else it is held (flowstop opens no cause).
  const filed = await commitSignal(ctx, db, run.user_id, signal, null, now);
  // Incidents are behind the workspace's run_incidents flag (Union first): off, the stop stays recorded and its
  // signal held, and no cause opens, nobody is handed one, no task is blocked.
  if (!(await workspaceKeyHasFeature(ctx, run.workspace, "run_incidents"))) return null;
  // Held: the live stops held under its key open their cause once they come from two changes; an older held stop
  // never joins, so neither the count nor the open reads a run per stop of any age. The cause's title is computed
  // from the breakage's name alone: it reaches its owner's session (handIncident), where neither stop
  // text (station output) nor the flow file's labels may.
  const heldSince = now - LIVE_STOP_MS;
  const changes = filed.task_id ? 0 : (await stopsOfWorks(ctx, await heldSignals(ctx, db.workspaceKey, fingerprint, heldSince), now)).works;
  const title = `${breakage && BREAKAGE_NAME.test(breakage) ? breakage : "A shared stop"} on ${changes} changes`;
  const causeId = filed.task_id ?? (changes >= 2 ? await openCauseOfHeld(ctx, db, signal, now, { title, heldSince }) : null);
  if (causeId) await openIncidentIfShared(ctx, causeId, now);
  return causeId;
}

/**
 * Whether a stopped run still stands for its change: its task is open and no
 * newer run of the task replaced it. A superseded run's stop is history, and
 * resuming it would race the run that replaced it. Given the stop's
 * `workspace`, its task must be in it too.
 */
export async function standsForTask(ctx: any, run: Doc<"workflow_runs">, workspace?: string): Promise<boolean> {
  if (!run.task_id) return false;
  const task: Doc<"tasks"> | null = await ctx.db.get(run.task_id);
  if (!task || isTerminalTaskStatus(task.status)) return false;
  // A task in another workspace than the stop's cannot wait on it (tasks.addDepCore refuses), so it is no part of it.
  if (workspace !== undefined) {
    const ws = parseWorkspaceKey(workspace);
    if (!ws || !isSameWorkspace(task, ws)) return false;
  }
  const newest: Doc<"workflow_runs"> | null = await ctx.db.query("workflow_runs").withIndex("by_task", (q: any) => q.eq("task_id", run.task_id)).order("desc").first();
  return String(newest?._id) === String(run._id);
}

/** Whether a run still speaks for its work: its change, which names the one run that ships it (changes.md CH10), else its task. */
export async function standsForRun(ctx: any, run: Doc<"workflow_runs">, workspace?: string): Promise<boolean> {
  if (!run.change_id) return standsForTask(ctx, run, workspace);
  return (workspace === undefined || run.workspace === workspace) && standsForChange(ctx, run);
}

/**
 * The runs some flowstop signals are about that are still stopped by them
 * (failed, last stop under that signal's key, standing for an open change),
 * and how many changes they are of. A run counts only while its stop is live (LIVE_STOP_MS), or
 * once `causeId` already holds it: an incident keeps the runs it marked.
 */
async function stopsOfWorks(ctx: any, rows: Doc<"signals">[], now: number, causeId?: Id<"tasks">): Promise<{ runs: Doc<"workflow_runs">[]; works: number }> {
  const runs = new Map<string, Doc<"workflow_runs">>();
  for (const row of rows) {
    if (row.source !== FLOW_STOP_SOURCE) continue;
    const id = runIdOfSignal(ctx, row);
    if (!id || runs.has(String(id))) continue;
    const run: Doc<"workflow_runs"> | null = await ctx.db.get(id);
    if (run?.status !== "failed" || run.stop_fingerprint !== row.fingerprint) continue;
    // The fix shipped on the cause, stopping at the same exit, is the incident's own work: it cannot wait on itself.
    if (causeId && String(run.task_id) === String(causeId)) continue;
    const held =!!causeId && String(run.incident_task_id ?? "") === String(causeId);
    if (!held && now - run.updated_at > LIVE_STOP_MS) continue;
    if (await standsForRun(ctx, run, row.workspace)) runs.set(String(id), run);
  }
  return { runs: [...runs.values()], works: worksOf([...runs.values()]) };
}

/**
 * Whose change an incident goes to. A red main: the owner of the commit codecast judged the culprit, else of the newest
 * candidate with one. Anything else, or a red main with no culprit known: the change that hit it first, since a
 * breakage a change made (a failed deploy) stops that change before the ones behind it.
 */
async function ownerOfIncident(ctx: any, cause: Doc<"tasks">, runs: Doc<"workflow_runs">[]): Promise<ChangeOwner | null> {
  const workspace = cause.workspace;
  if (!workspace) return null;
  const firstStopped = [...runs].sort((a, b) => a.updated_at - b.updated_at);
  const repository = normalizeRepository(await repositoryOfRun(ctx, firstStopped[0]));
  if (repository && firstStopped[0].stop_fingerprint === flowStopFingerprint(repository, MAIN_RED)) {
    const reds: Doc<"main_reds">[] = await ctx.db.query("main_reds").withIndex("by_scope_status_created", (q: any) => q.eq("workspace", workspace).eq("repository", repository).eq("status", "red")).order("desc").take(OPEN_REDS_READ);
    for (const { payload } of reds) {
      const shas = payload.culprit_exact ? [payload.culprit_sha] : payload.candidates.slice(-MAX_BRIEFED_CANDIDATES).reverse();
      for (const sha of shas) {
        const commit = await commitBySha(ctx, workspace, repository, sha);
        const owner = commit ? await ownerOfCommit(ctx, commit, { workspace, team_id: cause.team_id }) : null;
        if (owner) return owner;
      }
    }
  }
  for (const run of firstStopped) {
    const owner = await ownerOfRun(ctx, run, workspace);
    if (owner) return owner;
  }
  return null;
}

/** Whether an incident is still with the retired @release role, which it was handed to before incidents went to their
 *  owners: it is handed on. Anyone else's assignment stands. */
async function heldByRelease(ctx: any, assignee: string): Promise<boolean> {
  const id = ctx.db.normalizeId("org_roles", assignee);
  const role: Doc<"org_roles"> | null = id ? await ctx.db.get(id) : null;
  return role?.handle === "release";
}

/** Assign an incident to its owner, codecast's own act, and tell their session, or them when none can be told. */
async function handIncident(ctx: any, cause: Doc<"tasks">, owner: ChangeOwner, now: number): Promise<void> {
  const to = String(owner.user_id);
  await recordTaskChange(ctx, cause._id, bySystem, [["assignee", cause.assignee, to]], now);
  await patchTask(ctx, cause, { assignee: to, updated_at: now });
  await subscribeUser(ctx, owner.user_id, cause._id, "assignee", "agent");
  const said = `${cause.short_id} "${cause.title}" stops other changes, and it is yours to clear.`;
  if (owner.session) await tellOwnerSession(ctx, owner.session, `${said} Read it with cast task show ${cause.short_id}, resolve the cause, and verify recovery before closing it. Closing it resumes the blocked changes.`, `incident:${cause._id}`);
  else await emitNotification(ctx, { event_type: "task_assigned", actor_name: "codecast", entity_type: "task", entity_id: String(cause._id), message: said, direct_recipient_id: owner.user_id });
}

/**
 * Hand on the open incidents still with a @release role, with no new stop to do it (the cron's pass). Each role's open
 * tasks are read a page per mutation, and each incident is handed in one of its own (handOnIncident), so a role with a
 * long list is read to its end. With none left, a pass writes nothing.
 */
export const handOnReleaseIncidents = internalMutation({
  args: {},
  handler: async (ctx): Promise<void> => {
    const roles: Doc<"org_roles">[] = await ctx.db.query("org_roles").withIndex("by_handle", (q: any) => q.eq("handle", "release")).take(RELEASE_ROLES_READ);
    if (roles.length === RELEASE_ROLES_READ) console.warn(`[flowStops] only the first ${RELEASE_ROLES_READ} @release roles' incidents are read`);
    for (const role of roles) {
      for (const status of TASK_STATUS_CATEGORIES.filter((s) => !isTerminalTaskStatus(s))) {
        const first = await ctx.db.query("tasks").withIndex("by_assignee_status", (q: any) => q.eq("assignee", String(role._id)).eq("status", status)).first();
        if (first) await ctx.scheduler.runAfter(0, internal.flowStops.handOnPage, { role_id: role._id, status, cursor: null });
      }
    }
  },
});

export const handOnPage = internalMutation({
  args: { role_id: v.id("org_roles"), status: v.string(), cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, args): Promise<void> => {
    const page = await ctx.db.query("tasks").withIndex("by_assignee_status", (q: any) => q.eq("assignee", String(args.role_id)).eq("status", args.status)).paginate({ cursor: args.cursor, numItems: HELD_PAGE });
    for (const task of page.page) if (holdsFlowStop(task.cause?.fingerprints)) await ctx.scheduler.runAfter(0, internal.flowStops.handOnIncident, { cause_id: task._id });
    if (!page.isDone) await ctx.scheduler.runAfter(0, internal.flowStops.handOnPage, { ...args, cursor: page.continueCursor });
  },
});

/** One incident handed on, read again first: closed, or given to someone since, it is left alone. With no run left that
 *  names an owner it goes to the person it was filed under. */
export const handOnIncident = internalMutation({
  args: { cause_id: v.id("tasks") },
  handler: async (ctx, args): Promise<void> => {
    const cause: Doc<"tasks"> | null = await ctx.db.get(args.cause_id);
    if (!cause?.workspace || !cause.assignee || isTerminalTaskStatus(cause.status) || !holdsFlowStop(cause.cause?.fingerprints) || !(await heldByRelease(ctx, cause.assignee))) return;
    const marked: Doc<"workflow_runs">[] = await ctx.db.query("workflow_runs").withIndex("by_incident_status", (q: any) => q.eq("incident_task_id", cause._id).eq("status", "failed")).take(INCIDENT_RUNS_READ);
    const runs = marked.filter((r) => stoppedBy(r, cause));
    const owner = (runs.length ? await ownerOfIncident(ctx, cause, runs) : null)
      ?? ((await workspaceGrantsAccess(ctx, cause.user_id, cause.workspace)) ? { user_id: cause.user_id, session: null } : null);
    if (owner) await handIncident(ctx, cause, owner, Date.now());
  },
});

/**
 * A cause holding stops of two or more runs on different tasks is an
 * incident: handed to whoever's change caused it (ownerOfIncident) when nobody
 * holds it yet, or the retired @release does, and each run it holds marked with it and its task blocked by
 * it. One run stopping twice, or two runs of one task, is not an incident.
 * Every write is skipped when already made, so a repeat changes nothing.
 */
export async function openIncidentIfShared(ctx: any, causeId: Id<"tasks">, now: number): Promise<boolean> {
  const cause: Doc<"tasks"> | null = await ctx.db.get(causeId);
  if (!cause || isTerminalTaskStatus(cause.status)) return false;
  const rows: Doc<"signals">[] = await ctx.db.query("signals").withIndex("by_task", (q: any) => q.eq("task_id", cause._id)).order("desc").take(CAUSE_SIGNALS_READ);
  const { runs, works } = await stopsOfWorks(ctx, rows, now, causeId);
  if (works < 2) return false;
  if (!cause.assignee || (await heldByRelease(ctx, cause.assignee))) {
    const owner = await ownerOfIncident(ctx, cause, runs);
    if (owner) await handIncident(ctx, cause, owner, now);
  }
  // One run's edge never fails the stop (or the close) that got here. A task the cause already waits on (the fix
  // its owner set it blocked by, stopping at the same exit) is the incident's own work, like the cause itself: never
  // marked, since its edge would close a loop. A graph too large to check marks the runs but adds no edge.
  const ws = parseWorkspaceKey(cause.workspace);
  const upstream = ws ? await openUpstream(ctx, cause, ws).catch(() => null) : null;
  for (const run of runs) {
    if (String(run.incident_task_id ?? "") === String(causeId)) continue;
    const task: Doc<"tasks"> | null = run.task_id ? await ctx.db.get(run.task_id) : null;
    if (task && upstream?.has(task.short_id)) continue;
    await ctx.db.patch(run._id, { incident_task_id: causeId });
    if (!task || !upstream || isTerminalTaskStatus(task.status)) continue;
    try {
      await addDepCore(ctx, run.user_id, { short_id: task.short_id, blocked_by: cause.short_id });
    } catch (e) {
      console.error(`[flowStops] ${task.short_id} not blocked by ${cause.short_id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return true;
}

/** Whether a run marked with a task is still stopped by it: failed at a shared stop, under one of the cause's keys when
 *  the task is a run-stop cause. A task a person filed holds the runs a cause it superseded passed on by the mark alone
 *  (settleIncidentRuns), since taking their keys would make it an incident nobody works on. */
const stoppedBy = (run: Doc<"workflow_runs">, cause: Pick<Doc<"tasks">, "cause">) =>
  run.status === "failed" && isFlowStop(run.fail_reason) && !!run.stop_fingerprint &&
  (!holdsFlowStop(cause.cause?.fingerprints) || cause.cause!.fingerprints.includes(run.stop_fingerprint));

/** Whether the incident a run is marked with still holds it: that cause open and still the run's stop. A mark left from
 *  a closed incident, or a run that failed again for another reason, holds nothing. */
export async function heldByIncident(ctx: { db: any }, run: Doc<"workflow_runs">): Promise<boolean> {
  if (!run.incident_task_id) return false;
  const cause: Doc<"tasks"> | null = await ctx.db.get(run.incident_task_id);
  return !!cause && !isTerminalTaskStatus(cause.status) && stoppedBy(run, cause);
}

/** Whether a line carries out the run's queued resume (orgLineResumes.planQueuedResumes): a role's run, whether or not lines
 *  run now, so switching Flows off holds it until they are back on (linesRunIn's promise). */
export async function lineResumes(ctx: any, run: Doc<"workflow_runs">): Promise<boolean> {
  return !!run.org_role_id && !!(await ctx.db.get(run.org_role_id));
}

/**
 * A cause closed (taskWaits.releaseDependents; `cause` is its row before the
 * move). Dropped as another's duplicate, or superseded by another, it is not
 * fixed: its runs and stops move to the task it names, whose blockers their
 * tasks already took (taskLinks.dropDuplicate, supersedeCore). Else each run it holds that it still stops is
 * resumed at its station by its own scheduled mutation (resumeIncidentRun), so
 * an incident holding dozens of runs never runs them all inside the close.
 * Returns the runs scheduled.
 */
export async function settleIncidentRuns(ctx: any, cause: Doc<"tasks">, now = Date.now()): Promise<Id<"workflow_runs">[]> {
  const runs: Doc<"workflow_runs">[] = await ctx.db.query("workflow_runs").withIndex("by_incident_status", (q: any) => q.eq("incident_task_id", cause._id).eq("status", "failed")).take(INCIDENT_RUNS_READ);
  if (!runs.length) return [];
  const closed: Doc<"tasks"> | null = await ctx.db.get(cause._id);
  const next = closed?.status === "dropped" ? closed.duplicate_of ?? closed.superseded_by : undefined;
  const survivor = next ? await taskByRef(ctx, next) : null;
  if (closed && survivor && survivor._id !== cause._id && survivor.workspace === closed.workspace && !isTerminalTaskStatus(survivor.status)) {
    // The runs go to the survivor, which stops them (stoppedBy), is listed (openFlowStopIncidents), and resumes them
    // when it closes. Its stops and their keys go too only when it is a run-stop cause itself (a merge moved them
    // already): on a task a person filed they would make it an incident, which Ground and the line leave alone
    // (holdsFlowStop), so the fix would never be worked. A run of the survivor's own task is its own work: it never
    // waits on itself.
    const keyed = holdsFlowStop(survivor.cause?.fingerprints);
    if (keyed) await moveProblemSignals(ctx, closed.user_id, closed, survivor, now);
    for (const run of runs) if (String(run.task_id) !== String(survivor._id)) await ctx.db.patch(run._id, { incident_task_id: survivor._id });
    if (keyed) await openIncidentIfShared(ctx, survivor._id, now);
    return [];
  }
  const scheduled: Id<"workflow_runs">[] = [];
  for (const run of runs) {
    if (run.resume_queued || !run.stop_station || !stoppedBy(run, cause)) continue;
    await ctx.scheduler.runAfter(0, internal.flowStops.resumeIncidentRun, { run_id: run._id, cause_id: cause._id });
    scheduled.push(run._id);
  }
  return scheduled;
}

/** The state of a run's pull request, as GitHub's webhooks left it: null when the run has none, "unseen" when codecast
 *  holds no row of it, which its machine then looks up (getForDaemon's `pr_unseen`). */
async function prStateOf(ctx: { db: any }, run: Doc<"workflow_runs">): Promise<Doc<"pull_requests">["state"] | "unseen" | null> {
  if (!run.pr) return null;
  const rows: Doc<"pull_requests">[] = await ctx.db.query("pull_requests").withIndex("by_repository_number", (q: any) => q.eq("repository", normalizeRepository(run.pr!.repository)).eq("number", run.pr!.number)).collect();
  // One row a team: the run's own team's is the one its webhooks keep.
  return (rows.find((r) => String(r.team_id) === String(run.team_id)) ?? rows[0])?.state ?? "unseen";
}

/** Whether the machine picking up a run an incident held must look its pull request up itself. */
export const prUnseen = async (ctx: { db: any }, run: Doc<"workflow_runs">): Promise<boolean> =>
  !!run.incident_task_id && (await prStateOf(ctx, run)) === "unseen";

/**
 * Why a run cannot go on where it stopped, and what would let it, or null when nothing the server sees stops it.
 * `queued`: a line's sweep resumes it once its machine is back with a free slot, so one that is away only makes it
 * wait. A merged pull request stops nothing: a merge made outside the run already took it off the incident
 * (deployCarries.recordOutsideMerge), and one that is the run's own is what a failed deploy goes on from. Its checkout
 * is its machine's to see: a resume that finds it gone fails the run there (cli runFailure.ts resumeBlocked).
 */
async function cannotGoOn(ctx: { db: any }, run: Doc<"workflow_runs">, queued: boolean, resume: string, now: number): Promise<{ why: string; next: string } | null> {
  const id = await runMachine(ctx, run);
  const device: Doc<"devices"> | null = id ? await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", run.user_id).eq("device_id", id)).first() : null;
  if (!device) return { why: "the machine it ran on is no longer connected", next: "If the change is still wanted, start a new run." };
  // A run's command wakes no machine, so resumed at once on one that is away it would read running with nobody on it.
  if (!queued && now - device.last_seen >= DEVICE_ONLINE_MS) return { why: `${deviceDisplayName(device)}, the machine it ran on, is offline`, next: `Once it is back: \`${resume}\`.` };
  if ((await prStateOf(ctx, run)) === "closed") return { why: `its pull request ${run.pr!.repository}#${run.pr!.number} is closed`, next: "If the change is still wanted, start a new run." };
  return null;
}

/**
 * One run a closed incident stopped, resumed at its station: queued for a
 * line's run where a line carries out the queue, else at once on its machine,
 * as `cast workflow resume --at` does. Read again here, since the run may have
 * moved since the close: a run resumed, completed (a later deploy took its
 * change live), queued since, stopped since by something else, or replaced by
 * a newer run of its change is left as it is, as is one that cannot be resumed
 * from here (a trial's, its task closed). One that cannot go on (cannotGoOn:
 * its machine away, its pull request closed) stays failed too, and its change and its task say why: on
 * Dec 2 ct-104339's run was resumed for a closed pull request in a deleted
 * checkout, and read running for 29 hours with nothing working on it.
 */
export const resumeIncidentRun = internalMutation({
  args: { run_id: v.id("workflow_runs"), cause_id: v.id("tasks") },
  handler: async (ctx, args): Promise<boolean> => {
    const run: Doc<"workflow_runs"> | null = await ctx.db.get(args.run_id);
    const cause: Doc<"tasks"> | null = await ctx.db.get(args.cause_id);
    if (!run || !cause || run.resume_queued || !run.stop_station || String(run.incident_task_id ?? "") !== String(cause._id) || !stoppedBy(run, cause)) return false;
    if (!(await standsForRun(ctx, run))) return false;
    const queue = await lineResumes(ctx, run);
    const stuck = await cannotGoOn(ctx, run, queue, `cast workflow resume ${await runRefOf(ctx, run)} --at ${run.stop_station}`, Date.now());
    if (stuck) {
      // An incident can close, reopen and close again.
      await noteOnRun(ctx, run, { kind: "note", author: "codecast", once: true, copy: true, text: `Not resumed when ${cause.short_id} closed: ${stuck.why}. The run stays failed. ${stuck.next}` });
      return false;
    }
    try {
      await resumeFailedRunCore(ctx, run.user_id, run._id, run.stop_station, { queue });
      return true;
    } catch (e) {
      // Its refusals come before any write, so nothing is left half done.
      if (!(e instanceof ConvexError)) throw e;
      return false;
    }
  },
});

export type FlowStopIncident = {
  task_id: Id<"tasks">;
  short_id: string;
  title: string;
  status: string;
  assignee: string | null;
  runs: Array<{ run_id: Id<"workflow_runs">; task_short_id: string | null; change_short_id?: string | null; station: string | null; stopped_at: number }>;
};

/**
 * The workspace's open incidents: open causes its flowstop signals reached
 * that still stop runs marked with them, each the newest run of an open task.
 * What `cast release sweep` lists.
 */
export async function openFlowStopIncidents(ctx: any, workspace: string): Promise<FlowStopIncident[]> {
  const rows: Doc<"signals">[] = await ctx.db
    .query("signals")
    .withIndex("by_workspace_source_created", (q: any) => q.eq("workspace", workspace).eq("source", FLOW_STOP_SOURCE))
    .order("desc")
    .take(WORKSPACE_STOPS_READ);
  const out: FlowStopIncident[] = [];
  const seen = new Set<string>();
  const listed = new Set<string>();
  for (const row of rows) {
    if (!row.task_id || seen.has(String(row.task_id))) continue;
    seen.add(String(row.task_id));
    const cause = await holderOf(ctx, await ctx.db.get(row.task_id));
    if (!cause || listed.has(String(cause._id))) continue;
    listed.add(String(cause._id));
    const marked: Doc<"workflow_runs">[] = await ctx.db.query("workflow_runs").withIndex("by_incident_status", (q: any) => q.eq("incident_task_id", cause._id).eq("status", "failed")).take(INCIDENT_RUNS_READ);
    const runs: FlowStopIncident["runs"] = [];
    for (const r of marked) {
      if (!stoppedBy(r, cause) || !(await standsForRun(ctx, r))) continue;
      const task: Doc<"tasks"> | null = r.task_id ? await ctx.db.get(r.task_id) : null;
      runs.push({ run_id: r._id, task_short_id: task?.short_id ?? null, change_short_id: (r.change_id && (await ctx.db.get(r.change_id))?.short_id) ?? null, station: r.stop_station ?? null, stopped_at: r.updated_at });
    }
    if (!runs.length) continue;
    out.push({ task_id: cause._id, short_id: cause.short_id, title: cause.title, status: cause.status, assignee: cause.assignee ?? null, runs });
  }
  return out;
}

/** Hops followed from a dropped cause to the task holding its runs now. */
const SUCCESSOR_HOPS = 5;

/** The open task holding a cause's runs: the cause itself, else the task it was dropped as a duplicate of or superseded
 *  by, in its workspace (settleIncidentRuns moved the runs there, and a task a person filed keeps no stops to find it by). */
async function holderOf(ctx: any, task: Doc<"tasks"> | null): Promise<Doc<"tasks"> | null> {
  for (let hops = 0; task && hops <= SUCCESSOR_HOPS; hops++) {
    if (!isTerminalTaskStatus(task.status)) return task;
    const next = task.status === "dropped" ? task.duplicate_of ?? task.superseded_by : undefined;
    const survivor: Doc<"tasks"> | null = next ? await taskByRef(ctx, next) : null;
    if (!survivor || survivor._id === task._id || survivor.workspace !== task.workspace) return null;
    task = survivor;
  }
  return null;
}

export const openIncidentsForCli = query({
  args: { api_token: v.string(), workspace: v.optional(v.union(v.literal("personal"), v.literal("team"))), team_id: v.optional(v.id("teams")) },
  handler: async (ctx, args): Promise<FlowStopIncident[]> => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) throw new ConvexError("Unauthorized");
    const { db } = await createWorkContext(ctx, { userId: auth.userId, workspace: args.workspace, team_id: args.team_id });
    return await openFlowStopIncidents(ctx, db.workspaceKey);
  },
});
