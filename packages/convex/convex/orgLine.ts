import { ConvexError, v } from "convex/values";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import { isWholeWorkspaceRole } from "@codecast/shared/contracts/orgLead";
import { lineStartsOn } from "@codecast/shared/contracts/roleAutonomy";
import { isTerminalTaskStatus, isUnblocked } from "@codecast/shared/tasks";
import { readinessLookups } from "./lib/taskGraph";
import type { Id } from "./_generated/dataModel";
import { resolveScope } from "./org";
import { pathUnderRoot } from "@codecast/shared/contracts";
import { capsFor, countersFor, roleHandsToday, utcDay, withHandsToday } from "./lib/orgCaps";
import { flowAdmits, flowHands, liveFlowFor, planLiveFlow } from "./liveFlows";
import { atCap } from "@codecast/shared/contracts/orgCapacity";
import { recordHandStart } from "./spawn";
import { ownersModelOn } from "./sessionOwners";
import { retainSessionCreator } from "./sessionLaunch";
import { insertTaskComment, moveTaskStatus } from "./tasks";
import { RUN_RELEASED } from "./lib/runHold";
import { createRunCore, isLiveRunStatus, queueRunOnDaemon } from "./workflow_runs";
import { planQueuedResumes, resumePlanned } from "./orgLineResumes";
import { verifyApiToken } from "./apiTokens";
import { lineSlugOf } from "./orgRoles";
import { flowsOf, isLineRunSlug, lineRouteFor, liveFlowOn, workspaceFlows } from "./workflows";
import { seatPlace } from "./lib/seatPlace";
import { deviceWorking, readOnce, readOnlyPass, runsWaitingOnAPerson, slotRuns } from "./lib/linePlacement";
import { askOfFlow, claimSlot, freeSlots, LINE_RUNS_PER_RUNNER, lineLoadFor, loadWorking, ownMachineTakes, seatOf, type LineLoad, type LineLoads, type RunAsk, type RunPlace } from "./lib/lineLoad";
import { flowRepository } from "./lib/flowRoute";
import { allRolesInBoundary, projectLeadRole, resolveRoleRef, userCanAccessRole } from "./lib/orgAccess";
import { taskWork } from "./lib/orgOwnership";
import { ownerOf, projectLeadOf } from "@codecast/shared/contracts/orgLead";
import { chainHeadOf } from "@codecast/shared/contracts/orgAssignee";
import { CARD_GATE_NODE_ID } from "@codecast/shared/contracts/changeCard";
import { readyWithGoal } from "@codecast/shared/contracts/goalsBrief";
import { retiredFlowLine } from "@codecast/shared/contracts/flowPool";
import { byStartOrder, startValue } from "./lib/linePriority";
import { getAuthenticatedUserId } from "./pendingMessages";
import { accessJudgeFor, canAccessTask } from "./lib/access";
import { trialProjectOf } from "./lineTrial";
import { workspaceHasFeature } from "./lib/teamFeatureGuard";
import { holdsFlowStop } from "@codecast/shared/contracts/signalFingerprint";

// The line (docs/architecture/the-line.md L2, L9). A scope owns one workflow,
// named by `org_roles.line_workflow_slug`; the sweep below starts that
// workflow on every open task the role's agent is assigned to. Every function
// takes the db and the role row so the fake db tests drive the same code the
// cron runs.

type Ctx = { db: any };

// How many runs one sweep may start in total, so a large backlog is drained
// two minutes at a time instead of in one long mutation.
export const MAX_STARTS_PER_SWEEP = 10;


export const LINE_STARTED_PREFIX = "the flow started: run ";

export const agentAssignee = (role: { handle: string }) => `agent:${role.handle}`;

// L9 and LE6: what a role's line may start. Two kinds, both open, with no
// run yet, no blocker or wait still open, and work the role owns by the one
// ownership rule (org-staffing.md S26), so a wider role never starts what a
// narrower one owns:
//   - a task assigned to the role (its agent or the role itself);
//   - a cause (LE4): a task the signal door opened, grounded ready with a
//     goal_ref (LE5), unassigned or assigned to the role.
// A scoped role reads its scope through the resolver the scope feed uses; a
// whole workspace role reads what it was handed in its boundary plus the open
// causes there, since the rule leaves it the work no narrower role covers.
// In the line's start order (lib/linePriority.ts byStartOrder): the scored
// value of fixing each, then the most findings, then the oldest.
export async function lineCandidates(ctx: Ctx, role: any, limit = Infinity): Promise<any[]> {
  return (await rankedCandidates(ctx, role, limit)).map((c) => c.task);
}

export type RankedCandidate = { task: any; priority: number };

export async function rankedCandidates(ctx: Ctx, role: any, limit = Infinity): Promise<RankedCandidate[]> {
  const out: RankedCandidate[] = [];
  if (limit <= 0) return out;
  for await (const c of candidatesInOrder(ctx, role, limit)) if (out.push(c) >= limit) break;
  return out;
}

// Ranks the pool on the fields every task carries, then yields the owned,
// unblocked ones in that order: ownership, the trial check and the blocker
// reads cost reads per task, so a sweep that can start three pays for about
// three.
async function* candidatesInOrder(ctx: Ctx, role: any, expected: number): AsyncGenerator<RankedCandidate> {
  const assignees = new Set([agentAssignee(role), String(role._id)]);
  const ranked: RankedCandidate[] = [];
  const seen = new Set<string>();
  for (const task of await linePool(ctx, role, assignees)) {
    if (seen.has(String(task._id))) continue;
    seen.add(String(task._id));
    // A run-stop incident handed to the role is @release's to clear, never a hand's fix work (flowStops.ts).
    if (task.status !== "open" || task.workflow_run_id || task.ephemeral || holdsFlowStop(task.cause?.fingerprints)) continue;
    if (!assignees.has(task.assignee) && !(isReadyCause(task) && !task.assignee)) continue;
    ranked.push({ task, priority: startValue(task) });
  }
  ranked.sort((a, b) => byStartOrder(a.task, b.task));
  const roles = await allRolesInBoundary(ctx, role);
  yield* admissible(ctx, ranked, expected, async (c) => lineOwns(ctx, role, c.task, roles));
}

/** The ranked candidates a line may start, in order, until `limit` (admissible). */
export async function takeAdmissible<C extends { task: any }>(ctx: Ctx, ranked: C[], limit: number, keep: (c: C) => Promise<boolean>): Promise<C[]> {
  const out: C[] = [];
  if (limit <= 0) return out;
  for await (const c of admissible(ctx, ranked, limit, keep)) if (out.push(c) >= limit) break;
  return out;
}

/**
 * The ranked candidates a line may start, in order: those `keep` accepts,
 * outside a trial project, with no blocker open. In chunks sized for the
 * `expected` number a reader takes, so the blocker reads (task-graph.md TG1)
 * batch; a reader that stops early pays for no later chunk.
 */
async function* admissible<C extends { task: any }>(ctx: Ctx, ranked: C[], expected: number, keep: (c: C) => Promise<boolean>): AsyncGenerator<C> {
  const chunk = Math.min(Math.max(expected, 8), 64);
  for (let i = 0; i < ranked.length; i += chunk) {
    const owned: C[] = [];
    for (const c of ranked.slice(i, i + chunk)) {
      if (!(await keep(c))) continue;
      // A trial project's problems run only on the trial graph, started by
      // hand (lineTrial.ts); the role's own line would push and merge.
      if (await trialProjectOf(ctx, c.task)) continue;
      owned.push(c);
    }
    const lookupsFor = await readinessLookups(ctx, owned.map((c) => c.task));
    for (const c of owned) if (isUnblocked(c.task, lookupsFor(c.task).statusOf)) yield c;
  }
}

// Who works a task on the line: the one owner by the ownership rule (S26).
// A cause the signal door filed under a project and no plan goes to that
// project's lead (line-profile.md LP1), which settles a project two roles list
// by its owner_role_id instead of leaving the cause to nobody.
export async function lineOwnerOf(ctx: Ctx, task: any, roles: any[]): Promise<any | null> {
  if (task.source === "signal" && task.project_id && !task.plan_id) {
    const lead = projectLeadOf(await ctx.db.get(task.project_id), roles);
    if (lead.kind === "lead") return lead.role;
  }
  const owner = ownerOf(await taskWork(ctx, task), roles);
  return owner.kind === "owner" ? owner.role : null;
}

async function lineOwns(ctx: Ctx, role: any, task: any, roles: any[]): Promise<boolean> {
  return String((await lineOwnerOf(ctx, task, roles))?._id) === String(role._id);
}

// LE5: a cause reaches the line once ground marked it ready and named a goal it
// threatens. One that serves none stays parked, since ground would park it again.
export function isReadyCause(task: any): boolean {
  return task.source === "signal" && readyWithGoal(task);
}

// How many open, ready causes one pass reads per scope project (or per
// workspace, for a whole workspace role), oldest first: the window the sweep
// and the queue rank. A backlog longer than this drains window by window as
// its oldest causes start.
export const CAUSE_WINDOW = 200;

// The line's pool, read by the candidate predicate's own indexes: the open
// tasks handed to the role, and the open causes at `readiness` where it
// looks. The ownership rule then picks what is the role's (lineOwns).
async function linePool(ctx: Ctx, role: any, assignees: Set<string>, readiness: "ready" | "needs_context" = "ready"): Promise<any[]> {
  const rows: any[] = [];
  for (const a of assignees) rows.push(...await ctx.db.query("tasks").withIndex("by_assignee_status", (q: any) => q.eq("assignee", a).eq("status", "open")).collect());
  if (isWholeWorkspaceRole(role)) {
    const key = role.team_id ? `team:${role.team_id}` : `user:${role.scope_user_id}`;
    rows.push(...await ctx.db.query("tasks")
      .withIndex("by_workspace_source_status_readiness", (q: any) => q.eq("workspace", key).eq("source", "signal").eq("status", "open").eq("readiness", readiness))
      .take(CAUSE_WINDOW));
    return rows.filter((t) => t.workspace === key);
  }
  for (const projectId of role.scope?.project_ids ?? []) {
    rows.push(...await ctx.db.query("tasks")
      .withIndex("by_project_source_status_readiness", (q: any) => q.eq("project_id", projectId).eq("source", "signal").eq("status", "open").eq("readiness", readiness))
      .take(CAUSE_WINDOW));
  }
  // What the role's host may read, as its scope read did (org.resolveScope).
  const mayRead = await accessJudgeFor(ctx as any, role.host_user_id);
  const out: any[] = [];
  for (const t of rows) if (await mayRead("tasks", t)) out.push(t);
  return out;
}

// Whether the role's line may start a run now: active, its line's start switch
// on (learning-loop.md LL5), and hands left today.
export function roleMayStartHands(role: any, now: number): boolean {
  if (role.status !== "active" || !lineStartsOn(role)) return false;
  // A role retiring behind a knowledge handoff (org-staffing.md S32) starts
  // nothing new: its area already belongs to the heirs.
  if (role.handing_over?.retire) return false;
  return !atCap(countersFor(role, now).hands, capsFor(role).hands_per_day);
}

// LE6: the gate node a change card asks its person at (LE11), on a line run.
// One name in the contract, shared with the line page's admission state.
export const LINE_CARD_GATE_NODE = CARD_GATE_NODE_ID;

/**
 * A problem back in the line's queue: open, with no run, and no longer blocked
 * by the run that failed, so the sweep starts it in rank order. A lead puts a
 * failed problem back this way (`cast line requeue`), and a problem started by
 * hand while its role's machines are full lands here rather than on a machine
 * (`why` says that). The ended run stays on the task's run list.
 */
export async function requeueForSweep(ctx: Ctx, role: any, task: any, actor: Id<"users">, now: number, why?: string, until = "when a run finishes"): Promise<string> {
  const fresh = await ctx.db.get(task._id);
  await moveTaskStatus(ctx, fresh, "open", { actorUserId: actor, now, extra: RUN_RELEASED });
  const flow = await liveFlowFor(ctx, role.team_id);
  const starts = flow ? flow.on : roleMayStartHands(await withHandsToday(ctx, role, now), now);
  const line = flow ? "the team's live flow" : `@${role.handle}'s line`;
  const when = starts ? `${flow ? "the live flow" : `@${role.handle}'s sweep`} starts it in rank order${why ? ` ${until}` : ""}` : `${line} starts nothing now, so it waits until it is on`;
  return `${why ? `${why}, so ` : ""}${task.short_id} is back in the line's queue; ${when}.`;
}

/**
 * `cast line requeue <task>`: a lead puts a problem whose run failed or was
 * cancelled back on the line. Refused for a closed problem, a trial problem
 * (cast line trial rerun), one in no led project, and one whose run is live.
 */
export async function requeueCore(ctx: Ctx, userId: Id<"users">, ref: string, now = Date.now()): Promise<{ task: string; queued: string }> {
  const task: any = await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", ref)).first();
  if (!task || !(await canAccessTask(ctx as any, userId, task))) throw new ConvexError(`${ref}: no such problem`);
  if (isTerminalTaskStatus(task.status)) throw new ConvexError(`${ref} is ${task.status}: a closed problem is not put back on the line`);
  if (await trialProjectOf(ctx, task)) throw new ConvexError(`${ref} is a trial problem: cast line trial rerun ${ref} runs it again under the trial's budget`);
  const role = await projectLeadRole(ctx, task);
  if (!role) throw new ConvexError(`${ref}: no role leads its project, so no line would start it`);
  if (!(await userCanAccessRole(ctx, userId, role))) throw new ConvexError(`${ref}: you cannot steer @${role.handle}'s line`);
  const run: any = task.workflow_run_id ? await ctx.db.get(task.workflow_run_id) : null;
  if (run && isLiveRunStatus(run.status)) throw new ConvexError(`${ref}'s run ${run._id} is ${run.status}: cancel it from its run page first, or let it finish`);
  return { task: task.short_id, queued: await requeueForSweep(ctx, role, task, userId, now) };
}

export const requeueFromCli = mutation({
  args: { api_token: v.string(), task: v.string() },
  handler: async (ctx, args) => {
    const auth = await verifyApiToken(ctx, args.api_token, false);
    if (!auth) throw new ConvexError("Unauthorized");
    return requeueCore(ctx, auth.userId, args.task.trim());
  },
});


// LP6: the person who answers a role's cards is the person at the top of its
// reporting chain; a chain that ends without one falls back to its host.
export function answererOf(role: any, boundaryRoles: any[]): string {
  return chainHeadOf(role._id, boundaryRoles) ?? String(role.host_user_id);
}

export type AdmissionWait = "off" | "hands" | "runs";

// LE6: why the line may not admit its next cause now, or null when it may.
// `working` and `cap` are the role's load (lineLoadFor).
export function admissionWait(role: any, working: number, now: number, cap = LINE_RUNS_PER_RUNNER): AdmissionWait | null {
  if (!roleMayStartHands(role, now)) return atCap(countersFor(role, now).hands, capsFor(role).hands_per_day) ? "hands" : "off";
  if (working >= cap) return "runs";
  return null;
}

export function admissionWaitWords(wait: AdmissionWait, working: number, pooled = false): string {
  if (wait === "runs") return `${working} run${working === 1 ? "" : "s"} working on its machine${pooled ? "s" : ""}`;
  if (wait === "hands") return "hands cap reached";
  return "line is off";
}

// L9: one run for one task, through the same core createFromCli uses, with
// the role as the caller: the run belongs to whoever runs the role's
// standing session, its spawner is that session (so hands spawn under the
// role, L1), its cwd is that session's folder (seatPlace), and its workflow
// is that person's row with the line's slug. When they have no such row (the slug names a shipped
// template that was never pushed) the run carries `workflow_name` = the
// slug and no `workflow_id`; `cast workflow run-daemon` resolves the shipped
// template by that name (workflow/daemonGraph.ts).
export async function startLineRun(ctx: Ctx, role: any, task: any, now = Date.now(), place?: RunPlace): Promise<Id<"workflow_runs">> {
  const { runId, primaryConvId } = await startRoleRun(ctx, role, { slug: lineSlugOf(role), task, goal: task.title, now, place });
  await insertTaskComment(ctx, task._id, {
    author: `@${role.handle}`,
    text: `${LINE_STARTED_PREFIX}${runId}`,
    comment_type: "progress",
    conversation_id: primaryConvId,
  });
  return runId;
}

/** The workflows row a role's run of `slug` on `task` takes, for the person its seat runs as; `waiting` when its team's
 *  live flow routes the task nowhere yet. */
export async function flowOfStart(ctx: Ctx, seatId: Id<"users">, slug: string, task?: any): Promise<{ workflow: any; waiting?: string }> {
  // A line run on a problem takes its live flow's family member, else the version that serves its scenario (workflows.lineRouteFor).
  const route = isLineRunSlug(slug) ? await lineRouteFor(ctx, seatId, task) : null;
  if (route?.waiting) return { workflow: null, waiting: route.waiting };
  return { workflow: route?.workflow ?? await ctx.db.query("workflows").withIndex("by_user_slug", (q: any) => q.eq("user_id", seatId).eq("slug", slug)).first() };
}

/** The flow a role's run of `slug` (its own line by default) on `task` takes. With no task, the one its workspace's
 *  problems take when none of its versions serves their source. */
async function roleFlow(ctx: Ctx, role: any, task?: any, slug: string = lineSlugOf(role)): Promise<any> {
  const { runner } = await seatOf(ctx, role);
  return (await flowOfStart(ctx, runner as Id<"users">, slug, task ?? (role.team_id ? { workspace: `team:${role.team_id}` } : null))).workflow;
}

/** What that run asks of its machines: its flow's repository and the agents its stations start (lineLoad.askOfFlow). */
export const askOfStart = async (ctx: Ctx, role: any, task?: any, slug?: string): Promise<RunAsk> => askOfFlow(ctx, await roleFlow(ctx, role, task, slug));

/** Everything a role's problems can ask, each once: its own flow's, and each flow's that serves a source. */
async function startAsks(ctx: Ctx, role: any): Promise<RunAsk[]> {
  const slug = lineSlugOf(role);
  const asks = new Map<string, RunAsk>();
  const add = (ask: RunAsk) => asks.set(`${ask.repository ?? ""}|${ask.needs?.join(",") ?? ""}`, ask);
  add(await askOfStart(ctx, role));
  if (!isLineRunSlug(slug)) return [...asks.values()];
  const { runner } = await seatOf(ctx, role);
  const live = role.team_id ? await liveFlowOn(ctx, `team:${role.team_id}`) : null;
  const rows = live ? await workspaceFlows(ctx, live.workspace) : await flowsOf(ctx, runner as Id<"users">);
  for (const w of rows) if (live || w.serves?.length) add(await askOfFlow(ctx, w));
  return [...asks.values()];
}

export type Turn = { load: LineLoad; place?: RunPlace; started: boolean };

/**
 * A role's problems, each at its turn in rank order: on the machines of the
 * repository its own flow names that can start that flow's agents, taking a
 * slot there when one is free. One
 * that finds none takes nothing, so what other machines can take behind it
 * still starts. The sweep starts by this and the queue says why by it.
 * `allFull` is true once no later problem could start.
 */
async function lineTurns(ctx: Ctx, role: any, now: number, loads: LineLoads, roles?: any[]) {
  const asks = await startAsks(ctx, role);
  const loadOf = (ask: RunAsk) => lineLoadFor(ctx, role, now, loads, roles, ask);
  return {
    async take(task: any): Promise<Turn> {
      const load = await loadOf(asks.length === 1 ? asks[0] : await askOfStart(ctx, role, task));
      if (freeSlots(load) <= 0) return { load, started: false };
      return { load, place: claimSlot(load), started: true };
    },
    async allFull(): Promise<boolean> {
      for (const ask of asks) if (freeSlots(await loadOf(ask)) > 0) return false;
      return true;
    },
  };
}

/**
 * One run of a graph as the role, on its seat: startLineRun's for a cause,
 * and a graph the line runs beside its causes with no task of its own (a
 * wrong finding's diagnosis, learning-loop.md LL11), which names its subject
 * in the goal.
 */
export async function startRoleRun(ctx: Ctx, role: any, o: { slug: string; task?: any; goal: string; now: number; place?: RunPlace }): Promise<{ runId: Id<"workflow_runs">; primaryConvId: Id<"conversations"> }> {
  const { slug, task, now } = o;
  const anchor = role.anchor_id ? await ctx.db.get(role.anchor_id) : null;
  const standing = anchor?.conversation_id ? await ctx.db.get(anchor.conversation_id) : null;
  const place = seatPlace(role, standing);
  const seatId: Id<"users"> = place.runner_user_id;
  // A run placed on a machine of the team's pool runs as that machine's account (its daemon drives it, its sessions
  // bill there); the seat's person owns it, so its cards and its hands' filing stay theirs.
  const hostId: Id<"users"> = (o.place?.user as Id<"users"> | undefined) ?? seatId;
  const { workflow, waiting } = await flowOfStart(ctx, seatId, slug, task);
  if (waiting) throw new ConvexError(`${task?.short_id ?? "this problem"} waits: ${waiting} in its team's live flow`);
  // Every caller admits the run first, which gives it a machine or keeps it waiting.
  if (!o.place && !(await ownMachineTakes(ctx, role, now, flowRepository(workflow)))) throw new ConvexError(`${workflow.name} runs in ${flowRepository(workflow)}, and no machine offering it was picked for this run`);

  // L8 is createRunCore's: the run's ACCESS key comes from the task's own
  // workspace, so a task private to its owner inside a team keeps a private
  // run. The task leaves `open` the moment its run exists, which is also
  // what keeps the next sweep from starting it twice.
  const { run_id: runId, primary_conversation_id: primaryConvId } = await createRunCore(ctx, hostId, {
    workflow_name: workflow?.name ?? slug,
    workflow_id: workflow?._id,
    task,
    goal_override: o.goal,
    project_path: o.place?.project_path ?? place.project_path,
    spawner_conversation_id: anchor?.conversation_id ?? undefined,
    org_role_id: role._id,
    fallback_team_id: role.team_id ?? undefined,
    fresh_branch: isLineRunSlug(slug),
    now,
  });

  // Under the session_owners feature the role started it, so no person owns it: it is the role's.
  if (!(await ownersModelOn(ctx, await ctx.db.get(primaryConvId)))) await retainSessionCreator(ctx, primaryConvId, seatId, hostId);
  // A placed run names its machine from the start, so the pool counts it
  // there before a runner claims it.
  if (o.place) await ctx.db.patch(runId, { runner_device: o.place.device });
  await queueRunOnDaemon(ctx, hostId, runId, { slug: workflow?.slug ?? slug, now, ...(o.place ? { device: o.place.device } : {}) });

  // The run's primary session is a hand of the role: it counts against
  // caps.hands_per_day and carries org_role_id, the same as a spawn.
  await recordHandStart(ctx, role, primaryConvId, true);
  return { runId, primaryConvId };
}

export type SweepResult = {
  started: Array<{ role_id: string; task_id: string; run_id: string; place?: RunPlace; live_flow_id?: string }>;
  skipped_capped: string[];
  // Roles whose next cause waits for a run on their machine to finish (LE6).
  skipped_busy: string[];
  // Failed runs queued to resume (cast workflow resume --queue), each back on its own machine.
  resumed?: Array<{ run_id: string; device: string }>;
  // A dry pass (orgLine.explain) also says each load it read.
  loads?: Array<{ runner: string; project_path: string; working: number; cap: number; pool: Array<{ device: string; root: string; runs: number; working: number }> | null }>;
};

// L9 and LE6: every two minutes. Paused roles and roles whose line's start
// switch is off (learning-loop.md LL5: caps.line_on, under the role's own
// switch) never start anything, and every line starts off. A role admits its
// candidates highest priority first while fewer than LINE_RUNS_PER_RUNNER
// runs work on its runner's machine (across every line that person runs) and
// its hands are under caps.hands_per_day; a role at either cap is reported
// and waits for a run to finish, pause or ask, or for tomorrow.
//
// A pass reads only what it can start: a role's candidates are read in order
// until the sweep's own limit, the hands left or every machine they could use
// is spent, and never past CAUSE_WINDOW of them. `dry` decides the
// same way and starts nothing (orgLine.explain).
//
// The pass is two steps so it commits at volume. Planning reads every role,
// load and candidate, megabytes of rows that stations write all the time (a
// task comment, a run's node), so it runs as a query, which no write can
// fail. Each start is then its own small mutation (startPlanned) that reads
// only the rows it changes and checks them again. As one mutation the pass
// lost the write race on nearly every attempt (148 runs, 3 commits in 28
// minutes on 2026-10-23).
/** Whether a workspace's lines may start work: Flows on (the team's switch),
 *  and Org on, since a line runs as a role. Either off starts nothing, and
 *  turning them back on resumes from the same rows. Cached per pass. */
export async function linesRunIn(ctx: Ctx, scope: { team_id?: any; scope_user_id?: any }, seen: Map<string, boolean>): Promise<boolean> {
  const key = scope.team_id ? `t:${scope.team_id}` : `u:${scope.scope_user_id ?? ""}`;
  const known = seen.get(key);
  if (known !== undefined) return known;
  const ws = { team_id: scope.team_id ?? null, user_id: scope.scope_user_id ?? null };
  const on = (await workspaceHasFeature(ctx, ws, "line")) && (await workspaceHasFeature(ctx, ws, "org"));
  seen.set(key, on);
  return on;
}

export async function planSweep(ctx: Ctx, now = Date.now(), o: { loads?: boolean } = {}): Promise<SweepResult> {
  const result: SweepResult = { started: [], skipped_capped: [], skipped_busy: [] };
  const featureOn = new Map<string, boolean>();
  const roles: any[] = await ctx.db.query("org_roles").collect();
  // One load per runner and folder, shared by every role that runs there in
  // this pass: a pool's slots, else the runner's own machine.
  const loads: LineLoads = new Map();
  // Each candidate's flow is looked up among its runner's flows, read once a pass.
  const flowReads = readOnlyPass(ctx);
  // A team's live flow admits for all its leads, from one queue (liveFlows.ts);
  // while it exists, on or off, they admit nothing on their own.
  const flows: any[] = await ctx.db.query("live_flows").collect();
  const flowTeams = new Set(flows.map((f) => String(f.team_id ?? "")));
  result.resumed = await planQueuedResumes(ctx, now, roles, loads, featureOn, new Map(flows.map((f) => [String(f.team_id ?? ""), f])));
  for (const flow of flows) {
    if (!flow.on || result.started.length >= MAX_STARTS_PER_SWEEP) continue;
    if (!(await linesRunIn(ctx, { team_id: flow.team_id }, featureOn))) continue;
    const planned = await planLiveFlow(ctx, flow, roles, now, MAX_STARTS_PER_SWEEP - result.started.length, loads);
    result.started.push(...planned.starts.map((st) => ({ ...st, run_id: "planned" })));
    if (planned.waiting) (planned.waiting.includes("working on") ? result.skipped_busy : result.skipped_capped).push(`live:${flow._id}`);
  }
  for (const listed of roles) {
    if (result.started.length >= MAX_STARTS_PER_SWEEP) break;
    if (listed.status !== "active" || !lineStartsOn(listed) || retiredFlowLine(lineSlugOf(listed))) continue;
    const role = await withHandsToday(ctx, listed, now);
    if (role.team_id && flowTeams.has(String(role.team_id))) continue;
    if (!(await linesRunIn(ctx, role, featureOn))) continue;
    if (o.loads) {
      const before = loads.size;
      const load = await lineLoadFor(ctx, role, now, loads, roles, await askOfStart(flowReads, role));
      if (loads.size > before) (result.loads ??= []).push({ runner: load.runner, project_path: (await seatOf(ctx, role)).project_path ?? "", working: loadWorking(load), cap: load.cap, pool: load.pool ? load.pool.slots.map((sl) => ({ ...sl })) : null });
    }
    const id = String(role._id);
    const handsCap = capsFor(role).hands_per_day;
    const mayStart = roleMayStartHands(role, now);
    let handsLeft = !mayStart ? 0 : handsCap == null ? Infinity : handsCap - countersFor(role, now).hands;
    let turns: Awaited<ReturnType<typeof lineTurns>> | null = null;
    let seen = 0;
    // One past what may start tells whether a cause waits behind the limit.
    for await (const { task } of candidatesInOrder(ctx, role, Math.min(MAX_STARTS_PER_SWEEP - result.started.length, handsLeft) + 1)) {
      if (result.started.length >= MAX_STARTS_PER_SWEEP || ++seen > CAUSE_WINDOW) break;
      if (handsLeft <= 0) {
        result.skipped_capped.push(id);
        break;
      }
      turns ??= await lineTurns(flowReads, role, now, loads, roles);
      const turn = await turns.take(task);
      if (turn.started) {
        // A pool run goes to the machine with the most free slots, in its checkout.
        result.started.push({ role_id: id, task_id: String(task._id), run_id: "planned", ...(turn.place ? { place: turn.place } : {}) });
        handsLeft--;
        continue;
      }
      if (!result.skipped_busy.includes(id)) result.skipped_busy.push(id);
      if (await turns.allFull()) break;
    }
  }
  return result;
}

const QUEUED_RESUMES_READ = 200;

/**
 * Failed runs queued to resume (cast workflow resume --queue), oldest first, each on its own machine while that
 * machine has a free slot. They plan before any new start in the pass and take its slots: finishing work comes before
 * starting it. A team whose live flow is off resumes nothing, as it starts nothing; a hold is for the flow's new runs, so
 * work queued to resume goes on through one. Flows or Org off (linesRunIn) holds every line's queued resume until both
 * are on again. Only a machine that offers the line's checkout (a pool slot) takes a queued resume. A run a person
 * started by hand on a machine with a line slot resumes there, counted from that machine's slot (queuedPlace); one
 * outside any line resumes at once.
 */
async function planQueuedResumes(ctx: Ctx, now: number, roles: any[], loads: LineLoads, featureOn: Map<string, boolean>, flowsByTeam: Map<string, any>): Promise<Array<{ run_id: string; device: string }>> {
  const queued: any[] = await ctx.db.query("workflow_runs").withIndex("by_resume_queued", (q: any) => q.gt("resume_queued.since", 0)).take(QUEUED_RESUMES_READ);
  const out: Array<{ run_id: string; device: string }> = [];
  const flowReads = readOnlyPass(ctx);
  for (const run of queued) {
    if (out.length >= MAX_STARTS_PER_SWEEP) break;
    if (!run.runner_device) continue;
    const role = run.org_role_id ? roles.find((r) => String(r._id) === String(run.org_role_id)) : null;
    // Outside any line (a person's Ship): it resumes now, on its own machine, as `cast workflow resume` would, and
    // never stands in the queue ahead of runs a line carries out.
    if (!(await inLineScope(ctx, run, role))) {
      out.push({ run_id: String(run._id), device: run.runner_device });
      continue;
    }
    // A line's run waits while Flows or Org is off, as the line's starts do, and resumes from the queue once both are on.
    if (!(await linesRunIn(ctx, queuedScope(run, role), featureOn))) continue;
    if (run.org_role_id && role?.status !== "active") continue;
    const flow = flowsByTeam.get(String((role ?? run).team_id ?? ""));
    if (flow && !flow.on) continue;
    if (!role) {
      if (!out.some((o) => o.device === run.runner_device) && (await slotStillFree(ctx, null, queuedPlace(run)))) out.push({ run_id: String(run._id), device: run.runner_device });
      continue;
    }
    // Its machines are those of the repository it was placed in: one whose role sits in another repository stands on a
    // machine that is in no pool of the role's folder.
    const repository = await repositoryOfRun(flowReads, role, run);
    const load = await lineLoadFor(ctx, role, now, loads, roles, { repository });
    const slot = load.pool?.slots.find((s) => s.device === run.runner_device);
    if (repository && slot && !pathUnderRoot(run.project_path ?? "", slot.root)) continue;
    if (!slot || slot.runs - slot.working <= 0) continue;
    slot.working++;
    out.push({ run_id: String(run._id), device: run.runner_device });
  }
  return out;
}

/** The repository a role's run was placed in, whatever its flow names now (workflow_runs.flow_repository). A run from
 *  before that record, of a flow that names one, reads the checkout it stands in on its machine. Its flow's row is read
 *  once a pass. */
async function repositoryOfRun(ctx: Ctx, role: any, run: any): Promise<string | undefined> {
  if (run.flow_repository || !run.workflow_id) return run.flow_repository;
  const named = flowRepository(await readOnce(ctx, `flow:${run.workflow_id}`, () => ctx.db.get(run.workflow_id)));
  return named && ((await lineSlotOf(ctx, role, queuedPlace(run)))?.slot.origin ?? named);
}

/** Where a queued run's lines would run: its role's workspace, else its own. */
const queuedScope = (run: any, role: any) => role ?? { team_id: run.team_id, scope_user_id: run.team_id ? undefined : run.user_id };

/** Whether a run's queued resume is a line's to carry out, whether or not lines run now: its role still exists or, for
 *  a run no role started, its machine offers a line slot for its checkout. */
async function inLineScope(ctx: Ctx, run: any, role: any): Promise<boolean> {
  return run.org_role_id ? !!role : !!(await lineSlotOf(ctx, null, queuedPlace(run)));
}

/** A queued run's own machine and checkout; with no role to seat it, counted for the run's owner. */
const queuedPlace = (run: any): RunPlace => ({ device: run.runner_device, ...(run.org_role_id ? {} : { user: String(run.user_id) }), project_path: run.project_path ?? "" });

/** One planned resume, checked again: still queued, and, for a line's run, lines still on and its machine's slot still
 *  free (slotStillFree); a run outside any line counts no slot (planQueuedResumes). */
export async function resumePlanned(ctx: Ctx, runId: string, now = Date.now()): Promise<string | null> {
  const run = await ctx.db.get(runId);
  const role = run?.org_role_id ? await ctx.db.get(run.org_role_id) : null;
  if (!run?.resume_queued || !run.runner_device) return null;
  if (!(await inLineScope(ctx, run, role))) return resumeQueuedRun(ctx, run._id, now);
  if (!(await linesRunIn(ctx, queuedScope(run, role), new Map()))) return null;
  if (!(await slotStillFree(ctx, role, queuedPlace(run), role ? await repositoryOfRun(ctx, role, run) : undefined))) return null;
  return resumeQueuedRun(ctx, run._id, now);
}

/**
 * One planned start, checked again against the rows it changes: the role may
 * still start a hand, the task is still an open cause with no run, and a pool
 * machine still has a free slot. Null when any of that moved since the plan;
 * the next pass plans again.
 */
export async function startPlanned(ctx: Ctx, p: { role_id: string; task_id: string; place?: RunPlace; live_flow_id?: string }, now = Date.now()): Promise<string | null> {
  const stored = await ctx.db.get(p.role_id);
  if (!stored) return null;
  const role = p.live_flow_id ? stored : await withHandsToday(ctx, stored, now);
  // A live flow's start answers to the flow's switch and hands; the lead's own
  // line switch no longer decides (its lead is a watcher).
  const flow = p.live_flow_id ? await ctx.db.get(p.live_flow_id) : null;
  if (p.live_flow_id ? !flowAdmits(flow, now) || role.status !== "active" : !roleMayStartHands(role, now)) return null;
  if (!(await linesRunIn(ctx, role, new Map()))) return null;
  // A role whose line names a retired flow starts nothing; its lead sets a new line (performSetLine refuses a retired one).
  if (retiredFlowLine(lineSlugOf(role))) return null;
  const task = await ctx.db.get(p.task_id);
  if (!task || task.status !== "open" || task.workflow_run_id || task.ephemeral) return null;
  const repository = flowRepository(await roleFlow(ctx, role, task));
  if (p.place ? !(await slotStillFree(ctx, role, p.place, repository)) : !(await ownMachineTakes(ctx, role, now, repository))) return null;
  const runId = String(await startLineRun(ctx, role, task, now, p.place));
  if (flow) await ctx.db.patch(flow._id, { counters: { day: utcDay(now), hands: flowHands(flow, now) + 1 } });
  return runId;
}

// The line slot the planned machine offers for the place's checkout, if it offers one.
export async function lineSlotOf(ctx: Ctx, role: any, place: RunPlace): Promise<{ user: any; device: any; slot: any } | null> {
  const user = place.user ?? (await seatOf(ctx, role)).runner;
  const device = await ctx.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", user).eq("device_id", place.device)).first();
  const slot = (device?.line_slots ?? []).find((s: any) => place.project_path === s.root || place.project_path.startsWith(`${s.root.replace(/\/+$/, "")}/`));
  return slot ? { user, device, slot } : null;
}

// The planned machine's slot, counted from the runs on that machine alone.
export async function slotStillFree(ctx: Ctx, role: any, place: RunPlace, repository?: string): Promise<boolean> {
  const at = await lineSlotOf(ctx, role, place);
  if (!at || (repository && at.slot.origin !== repository)) return false;
  return (await deviceWorking(ctx, place.device, await runsWaitingOnAPerson(ctx, at.user))) < slotRuns(at.device, at.slot);
}

/** The pass in one transaction, as the tests drive it; `dry` plans only (orgLine.explain). */
export async function sweepCore(ctx: Ctx, now = Date.now(), o: { dry?: boolean } = {}): Promise<SweepResult> {
  // Planning writes nothing, so it counts each machine once (linePlacement.readOnlyPass); each start below counts afresh.
  const plan = await planSweep(readOnlyPass(ctx), now, { loads: o.dry });
  if (o.dry) return { ...plan, started: plan.started.map((s) => ({ ...s, run_id: `dry${s.place ? `@${s.place.device}` : ""}` })) };
  const resumed: NonNullable<SweepResult["resumed"]> = [];
  for (const r of plan.resumed ?? []) if (await resumePlanned(ctx, r.run_id, now)) resumed.push(r);
  const started: SweepResult["started"] = [];
  for (const s of plan.started) {
    const runId = await startPlanned(ctx, s, now);
    if (runId) started.push({ ...s, run_id: runId });
  }
  return { ...plan, started, resumed };
}

const placeArg = v.optional(v.object({ device: v.string(), user: v.optional(v.string()), project_path: v.string() }));

export const plan = internalQuery({
  args: {},
  handler: async (ctx): Promise<SweepResult> => planSweep(ctx),
});

export const resumeOne = internalMutation({
  args: { run_id: v.id("workflow_runs") },
  handler: async (ctx, args): Promise<string | null> => resumePlanned(ctx, args.run_id),
});

export const startOne = internalMutation({
  args: { role_id: v.id("org_roles"), task_id: v.id("tasks"), place: placeArg, live_flow_id: v.optional(v.id("live_flows")) },
  handler: async (ctx, args): Promise<string | null> => startPlanned(ctx, args),
});

export const sweep = internalAction({
  args: {},
  handler: async (ctx): Promise<SweepResult> => {
    const planned: SweepResult = await ctx.runQuery(internal.orgLine.plan, {});
    const resumed: NonNullable<SweepResult["resumed"]> = [];
    for (const r of planned.resumed ?? []) {
      if (await ctx.runMutation(internal.orgLine.resumeOne, { run_id: r.run_id as Id<"workflow_runs"> })) resumed.push(r);
    }
    const started: SweepResult["started"] = [];
    for (const s of planned.started) {
      const runId: string | null = await ctx.runMutation(internal.orgLine.startOne, { role_id: s.role_id as Id<"org_roles">, task_id: s.task_id as Id<"tasks">, ...(s.place ? { place: s.place } : {}), ...(s.live_flow_id ? { live_flow_id: s.live_flow_id as Id<"live_flows"> } : {}) });
      if (runId) started.push({ ...s, run_id: runId });
    }
    return { ...planned, started, resumed };
  },
});

/** What the next sweep would start, and which roles wait and why, starting nothing. */
export const explain = internalQuery({
  args: {},
  handler: async (ctx) => sweepCore(ctx, Date.now(), { dry: true }),
});

export type LineQueueItem = { task_id: string; short_id: string | null; title: string; cause: boolean; priority: number; waiting: string | null };
/** A cause the role leads that grounding held on a fact (readiness needs_context): the lead's to answer, never a
 *  person's For you. `note` is grounding's own words, the question inside them. */
export type LineAsk = { task_id: string; short_id: string | null; title: string; note: string | null; findings: number };
export type LineQueue = { role_id: string; working: number; runs_cap: number; hands: number; hands_cap: number | null; waiting: string | null; items: LineQueueItem[]; asks: LineAsk[] };

/** A note that parks a cause until more findings come asks nobody anything (web lineInbox waitsForFindings). */
const WAITS_FOR_FINDINGS = /\bwaits? (?:for|on) more (?:signals|findings)\b/i;

// A run's grounding asks no person: a cause it held on a fact waits for the
// role whose area holds its project (the lead its line runs as), oldest
// first. These are the role's asks, beside the queue it would start.
export async function lineAsksFor(ctx: Ctx, role: any): Promise<LineAsk[]> {
  const roles = await allRolesInBoundary(ctx, role);
  const seen = new Set<string>();
  const out: Array<LineAsk & { at: number }> = [];
  for (const task of await linePool(ctx, role, new Set([agentAssignee(role), String(role._id)]), "needs_context")) {
    if (seen.has(String(task._id))) continue;
    seen.add(String(task._id));
    if (task.source !== "signal" || task.status !== "open" || task.workflow_run_id || task.readiness !== "needs_context") continue;
    if (WAITS_FOR_FINDINGS.test(task.readiness_note ?? "")) continue;
    if (!(await lineOwns(ctx, role, task, roles))) continue;
    out.push({ task_id: String(task._id), short_id: task.short_id ?? null, title: task.title, note: task.readiness_note?.trim() || null, findings: task.cause?.signal_count ?? 0, at: task.created_at ?? task._creationTime ?? 0 });
  }
  return out.sort((a, b) => a.at - b.at).map(({ at: _at, ...a }) => a);
}

// LE6: the line page's queue for one role: its candidates in admission order,
// each with why it waits (null: it starts at the next sweep). `waiting` on the
// queue is why the head has not started. Each start takes a run slot on a
// machine its own flow can use and a hand (lineTurns, as the sweep), so an
// item waits behind whichever runs out before its turn.
export async function lineQueueFor(ctx: Ctx, role: any, now = Date.now()): Promise<LineQueue> {
  const reads = readOnlyPass(ctx);
  const ranked = await rankedCandidates(reads, role);
  const loads: LineLoads = new Map();
  const load = await lineLoadFor(reads, role, now, loads, undefined, await askOfStart(reads, role));
  const working = loadWorking(load);
  const hands = await roleHandsToday(ctx, role, now);
  const fullWait = (at: LineLoad) => (!at.pool && at.gap) || admissionWaitWords("runs", loadWorking(at), !!at.pool);
  const wait = admissionWait({ ...role, counters: { ...countersFor(role, now), hands } }, working, now, load.cap);
  const held = wait && wait !== "runs" ? admissionWaitWords(wait, working) : null;
  const idle = wait === "runs" ? fullWait(load) : held;
  const handsCap = capsFor(role).hands_per_day ?? null;
  const turns = ranked.length && !held ? await lineTurns(reads, role, now, loads) : null;
  let handsLeft = handsCap === null ? Infinity : handsCap - hands;
  const items: LineQueueItem[] = [];
  for (const { task, priority } of ranked) {
    let waiting = held;
    // The sweep checks hands before runs, so when both run out at once the
    // hands cap is the reason.
    if (turns && handsLeft <= 0) waiting = admissionWaitWords("hands", working);
    else if (turns) {
      const turn = await turns.take(task);
      if (turn.started) handsLeft--;
      else waiting = fullWait(turn.load);
    }
    items.push({ task_id: String(task._id), short_id: task.short_id ?? null, title: task.title, cause: task.source === "signal", priority, waiting });
  }
  return {
    role_id: String(role._id),
    working,
    runs_cap: load.cap,
    hands,
    hands_cap: handsCap,
    waiting: items.length ? items[0].waiting : idle,
    asks: await lineAsksFor(ctx, role),
    items,
  };
}

export const queue = query({
  args: { api_token: v.optional(v.string()), role_id: v.string() },
  handler: async (ctx, { api_token, role_id }): Promise<LineQueue | null> => {
    const userId = await getAuthenticatedUserId(ctx, api_token);
    if (!userId) return null;
    const role = await resolveRoleRef(ctx, role_id);
    if (!role || !(await userCanAccessRole(ctx, userId, role))) return null;
    return lineQueueFor(ctx, role);
  },
});
