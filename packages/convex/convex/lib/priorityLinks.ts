// What ties work to a priority without waiting for the pass, and the one
// place its status follows its work (pl-1199).
//
// The work path: a priority's linked tasks (its `refs` of kind task, and
// every task of the plans in its `refs`) and its mapped sessions, its own
// priority session aside (shared/contracts/priorities workPath). settleStatus
// reads them and writes the counts, and the status they give: once its work
// stops (an item finished, none in flight) evaluating when its priority
// session runs it, else done; active again once work is back in flight. It
// runs whenever a linked task's status, priority or plan changes
// (linkedTaskMoved, from every task write), whenever a priority's links
// change, and on a sweep of open priorities (priorityWorkSweep), which is how
// a session's own moves reach it. A done or set aside the person set stands.
//
// Links: a session gets priority_id when it is created or bound to a task or
// plan a priority links, and the session counts follow
// (lib/prioritySessionCount). A link is only ever to the session owner's own
// priority in the session's own workspace, the one the pass would map it in,
// and, as for the pass, never moves a session the person placed, or onto a
// priority they said it is not part of.
//
// Every read is an index lookup. A task's change schedules the settle of the
// priorities linking it (priorityTaskSettle), which reads its workspace's open
// and recently done priorities (workspacePriorities) and keeps those whose
// refs name the task or its plan: the task write itself reads none of them.

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/api";
import { isRunLog } from "@codecast/shared/contracts";
import { criticalPath, heldSetBy, isOpenPriority, lastPriorityKey, pathStatus, workPath, type CriticalPath, type PathSession, type PriorityLinkRef, type WorkPath } from "@codecast/shared/contracts/priorities";
import { activeGroup } from "./priorityGroup";
import { inOwnTeamFolder, sessionVisibility } from "./prioritySessionVisibility";
import { moveSessionCount } from "./prioritySessionCount";
import { machineSession, passOn, prioritiesOn, prioritiesPossibleFor } from "./priorityPassSchedule";
import { readerFor } from "./priorityAccess";
import { sessionRun } from "./prioritySessionGate";
import { rerankQueued } from "./startQueueRank";
import { refsOf } from "./priorityRefs";
import { pathSessionState } from "./prioritySessionState";
import { runsInParentProcess } from "@codecast/shared/contracts/runsInParent";

type Ctx = { db: any };
type Priority = Doc<"priorities">;
type Conv = Doc<"conversations">;
type Task = Doc<"tasks">;

/** A session a task or plan may link: never a role's seat, a trigger's run, a workflow's session or any subagent, a spawned worker included. */
const linksFromWork = (conv: Conv): boolean => !machineSession(conv) && !conv.is_subagent;

/** The most tasks of one linked plan the work path reads. */
export const PLAN_TASKS_READ = 200;

export { refsOf };

const names = (p: Pick<Priority, "refs" | "steps">, kind: PriorityLinkRef["kind"], id: string | undefined) => !!id && refsOf(p, kind).some((r) => r.id === id);

/** The most of one person's priorities in one workspace a link reads, the most recently active first. */
const OWN_READ = 100;
const ownReads = new WeakMap<object, Map<string, Promise<Priority[]>>>();

/** One person's priorities in one workspace, once per mutation: open ones (active, evaluating) first, each group most recently active first. */
function ownPriorities(ctx: Ctx, userId: Id<"users">, workspace: string): Promise<Priority[]> {
  let reads = ownReads.get(ctx.db);
  if (!reads) ownReads.set(ctx.db, (reads = new Map()));
  const key = `${userId}|${workspace}`;
  if (!reads.has(key)) {
    reads.set(key, ctx.db
      .query("priorities")
      .withIndex("by_user_workspace_active", (q: any) => q.eq("user_id", userId).eq("workspace", workspace))
      .order("desc")
      .take(OWN_READ)
      .then((rows: Priority[]) => rows.filter((p) => p.status !== "merged").sort((a, b) => Number(isOpenPriority(b)) - Number(isOpenPriority(a)))));
  }
  return reads.get(key)!;
}

/** The most of one workspace's priorities of one open status (active, evaluating, quiet) a task hook reads, the most recently active first. */
const WORKSPACE_OPEN_READ = 300;
/** The most of one workspace's done priorities a task hook reads, the most recently active first: an older one no task reopens. */
const WORKSPACE_DONE_READ = 100;

/**
 * Every member's priorities in one workspace a linked task can settle: its
 * active, evaluating and quiet ones (WORKSPACE_OPEN_READ each) and its newest done ones
 * (WORKSPACE_DONE_READ). Set-aside and merged ones never settle. No index
 * reaches a priority's refs, and whoever's task it is, a priority of anyone's
 * may link it (`cast task create --under`), so membership is read here, from
 * the priority's own refs, and nowhere else. Read only by the scheduled settle
 * (settleLinkedTask), never inside a task write, so a task write's read set
 * never holds a priority a pass writes.
 */
async function workspacePriorities(ctx: Ctx, workspace: string): Promise<Priority[]> {
  const read = (status: string, n: number): Promise<Priority[]> => ctx.db
    .query("priorities")
    .withIndex("by_workspace_status_active", (q: any) => q.eq("workspace", workspace).eq("status", status))
    .order("desc")
    .take(n);
  return (await Promise.all([read("active", WORKSPACE_OPEN_READ), read("evaluating", WORKSPACE_OPEN_READ), read("quiet", WORKSPACE_OPEN_READ), read("done", WORKSPACE_DONE_READ)])).flat();
}

// ── The critical path ──────────────────────────────────────────────────────

const taskByShortId = (ctx: Ctx, shortId: string): Promise<Task | null> => ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", shortId)).first();
const planByShortId = (ctx: Ctx, shortId: string): Promise<Doc<"plans"> | null> => ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", shortId)).first();

/**
 * Every task a priority links, each once: its task refs, then the tasks of its
 * plan refs (at most PLAN_TASKS_READ a plan), only those in its own workspace.
 */
export async function linkedTasks(ctx: Ctx, p: Pick<Priority, "refs" | "steps" | "workspace">): Promise<Task[]> {
  const out = new Map<string, Task>();
  for (const ref of refsOf(p)) {
    if (ref.kind === "task") {
      const t = await taskByShortId(ctx, ref.id);
      if (t) out.set(String(t._id), t);
      continue;
    }
    const plan = await planByShortId(ctx, ref.id);
    if (!plan) continue;
    const tasks: Task[] = await ctx.db.query("tasks").withIndex("by_plan_id", (q: any) => q.eq("plan_id", plan._id)).take(PLAN_TASKS_READ);
    for (const t of tasks) out.set(String(t._id), t);
  }
  return [...out.values()].filter((t) => t.workspace === p.workspace);
}

/** A priority's critical tasks, read from its linked tasks: display counts. */
export async function criticalPathOf(ctx: Ctx, p: Pick<Priority, "refs" | "steps" | "workspace">): Promise<CriticalPath> {
  return criticalPath(await linkedTasks(ctx, p));
}

/** The most of a priority's newest mapped sessions the work path reads. */
export const PATH_SESSIONS_READ = 50;

/**
 * A priority's mapped sessions as its work path reads them: the newest
 * PATH_SESSIONS_READ, its own priority session aside, and no role's seat,
 * trigger run or workflow (machineSession) nor subagent running inside its
 * parent's process (runsInParentProcess: its parent stands for it). A worker a
 * session spawned with a process of its own counts: it is the work.
 */
export async function pathSessions(ctx: Ctx, p: Pick<Priority, "_id" | "session_id">, now: number): Promise<PathSession[]> {
  const convs: Conv[] = await ctx.db.query("conversations").withIndex("by_priority", (q: any) => q.eq("priority_id", p._id)).order("desc").take(PATH_SESSIONS_READ);
  const counted = convs.filter((c) => String(c._id) !== String(p.session_id ?? "") && !runsInParentProcess(c) && !machineSession(c));
  return Promise.all(counted.map((c) => pathSessionState(ctx, c, now)));
}

/** A priority's critical tasks and its work path, from one read of its linked tasks. */
export async function pathsOf(ctx: Ctx, p: Priority, now: number): Promise<{ critical: CriticalPath; work: WorkPath }> {
  const tasks = await linkedTasks(ctx, p);
  return { critical: criticalPath(tasks), work: workPath(tasks, await pathSessions(ctx, p, now)) };
}

/**
 * Bring a priority in line with its work path (shared pathStatus): its counts,
 * and its status. Its work stopped: done at the time it stopped (and a done
 * one's time moves when an item that finished later joins it), or, when its
 * priority session runs it (lib/prioritySessionGate sessionRun: its OWNER in
 * the rollout, never whoever moved the task, and it has its session),
 * evaluating, its session told and woken (tellFromServer, kind settle) once per
 * entry. Back to active when work is back in flight, which clears its next
 * check (`check_at`); both keep its place, so one that comes back to active is
 * where it was, and only one the pass has since ended the place of comes back
 * after every active one. A sleeping one keeps its status until it wakes (its
 * work stopped because the person said not now). Never a set-aside, merged, or person- or session-held status. The
 * counts are always written: `in_flight` is the baseline the next settle
 * judges a done one's reopening against. Returns the status change it made.
 */
/** The finish time settleStatus moves a path-done row to, when an item that finished later joined it (and its status stands); else null. A done the person or its session set, or one its session runs, keeps its own time. */
export function movedDoneAt(p: Pick<Priority, "status" | "status_set_by" | "archived" | "done_at" | "finished">, path: Pick<WorkPath, "finished_at">, opts: { sessionRun?: boolean } = {}): number | null {
  // Only later, and only on a row already settled under the work path: one done by the old rule keeps the time it finished.
  return !opts.sessionRun && p.status === "done" && p.finished != null && !heldSetBy(p.status_set_by) && !p.archived && path.finished_at != null && path.finished_at > (p.done_at ?? 0) ? path.finished_at : null;
}

/** What a priority's session is told when its work stops and it enters evaluating. */
export const PATH_COMPLETE_NOTE = "Its work has stopped: nothing linked to it is in flight and at least one item finished, so it is now evaluating. Judge whether its done condition is met (open tasks still linked are yours to keep, drop or unlink), and set when to check with `cast priorities check <id> --at <when>`.";

export async function settleStatus(ctx: Ctx, priorityId: Id<"priorities">): Promise<"done" | "active" | "evaluating" | null> {
  const p: Priority | null = await ctx.db.get(priorityId);
  if (!p || p.status === "merged") return null;
  const now = Date.now();
  const { critical, work } = await pathsOf(ctx, p, now);
  // A restore stored its critical total before the work path: its first settle takes what has finished now as that baseline.
  const reopened_total = p.finished == null && p.reopened_total != null ? work.finished : p.reopened_total;
  const counts = {
    ...(p.critical_done !== critical.done || p.critical_total !== critical.total ? { critical_done: critical.done, critical_total: critical.total } : {}),
    ...(p.finished !== work.finished || p.in_flight !== work.in_flight ? { finished: work.finished, in_flight: work.in_flight } : {}),
    ...(reopened_total !== p.reopened_total ? { reopened_total } : {}),
  };
  const run = await sessionRun(ctx, p);
  const next = pathStatus({ ...p, reopened_total }, work, { sessionRun: run, asleep: (p.snoozed_until ?? 0) > now });
  // Done by its path, a person's reopening included: the pass's again.
  if (next === "done") await ctx.db.patch(p._id, { ...counts, status: "done", status_set_by: undefined, reopened_total: undefined, done_at: work.finished_at ?? now, snoozed_until: undefined, updated_at: now });
  else if (next === "active") {
    const placed = p.person_pos != null || p.ai_rank != null;
    const ai_rank = placed ? p.ai_rank : lastPriorityKey(await activeGroup(ctx, p.user_id, p.workspace));
    await ctx.db.patch(p._id, { ...counts, status: "active", done_at: undefined, check_at: undefined, ai_rank, updated_at: now });
  } else if (next === "evaluating") await ctx.db.patch(p._id, { ...counts, status: "evaluating", updated_at: now });
  else if (movedDoneAt(p, work, { sessionRun: run }) != null) {
    // Done by its path, and an item that finished later joined it: it finished then.
    await ctx.db.patch(p._id, { ...counts, done_at: work.finished_at, updated_at: now });
  } else if (Object.keys(counts).length) await ctx.db.patch(p._id, { ...counts, updated_at: now });
  // Entering evaluating: one wake per entry.
  if (next === "evaluating") {
    await (ctx as Ctx & { scheduler: any }).scheduler.runAfter(0, internal.prioritySessions.tellFromServer, { priority_id: p._id, text: PATH_COMPLETE_NOTE, wake: true, source_kind: "settle" });
  }
  return next;
}

/** Add task and plan refs to a priority, each once (one already there keeps who linked it), then settle it. Returns whether any was new. */
export async function addRefs(ctx: Ctx, priorityId: Id<"priorities">, refs: ReadonlyArray<PriorityLinkRef>, opts: { later?: boolean } = {}): Promise<boolean> {
  const p: Priority | null = await ctx.db.get(priorityId);
  if (!p) return false;
  const fresh = refs.filter((r, i) => !names(p, r.kind, r.id) && refs.findIndex((x) => x.kind === r.kind && x.id === r.id) === i);
  if (!fresh.length) return false;
  await ctx.db.patch(p._id, { refs: [...refsOf(p), ...fresh], updated_at: Date.now() });
  await (opts.later ? settleLater(ctx, p._id) : settleStatus(ctx, p._id));
  return true;
}

/**
 * Settle a priority in a mutation of its own, just after this one: for a write
 * that touches many priorities at once (the pass), since each settle reads its
 * newest mapped sessions and many of them would crowd one transaction's reads.
 */
export async function settleLater(ctx: Ctx, priorityId: Id<"priorities">): Promise<void> {
  await (ctx as Ctx & { scheduler: any }).scheduler.runAfter(0, (internal as any).priorityWorkSweep.settleOne, { id: priorityId });
}

/** "ct-12" or "pl-3" as a link ref's kind and id, or null for anything else. */
export function workRef(raw: string): { kind: PriorityLinkRef["kind"]; id: string } | null {
  const id = raw.trim().toLowerCase();
  return /^ct-\d+$/.test(id) ? { kind: "task", id } : /^pl-\d+$/.test(id) ? { kind: "plan", id } : null;
}

/**
 * Its owner or its priority session links a task or plan of the priority's
 * own workspace to it (`cast priorities link`), held from the pass ("person"),
 * and its status settles. A ref already there keeps who linked it.
 */
export async function linkWork(ctx: Ctx, p: Priority, raw: string): Promise<{ error: string } | { linked: boolean }> {
  const ref = workRef(raw);
  if (!ref) return { error: `"${raw}" is not a task or plan (ct-N or pl-N)` };
  const row: { workspace?: string } | null = ref.kind === "task" ? await taskByShortId(ctx, ref.id) : await planByShortId(ctx, ref.id);
  if (!row || row.workspace !== p.workspace) return { error: `no ${ref.kind} ${ref.id} in ${p.short_id}'s workspace` };
  return { linked: await addRefs(ctx, p._id, [{ ...ref, by: "person" }]) };
}

/** Take a task or plan off a priority's links (`cast priorities unlink`), and settle its status. */
export async function unlinkWork(ctx: Ctx, p: Priority, raw: string): Promise<{ error: string } | { unlinked: true }> {
  const ref = workRef(raw);
  if (!ref) return { error: `"${raw}" is not a task or plan (ct-N or pl-N)` };
  const refs = p.refs ?? [];
  const kept = refs.filter((r) => !(r.kind === ref.kind && r.id === ref.id));
  if (kept.length === refs.length) return { error: `${p.short_id} does not link ${ref.id}` };
  await ctx.db.patch(p._id, { refs: kept, updated_at: Date.now() });
  await settleStatus(ctx, p._id);
  return { unlinked: true };
}

/** The write moves a task's place on its priorities' paths: its status (in flight, done, or neither), its priority (the critical mark), or its plan. */
export function movesCriticalPath(task: { status?: string; priority?: string; plan_id?: unknown }, updates: Record<string, any>): boolean {
  const status = "status" in updates && updates.status !== task.status;
  const priority = "priority" in updates && updates.priority !== task.priority;
  const plan = "plan_id" in updates && String(updates.plan_id ?? "") !== String(task.plan_id ?? "");
  return status || priority || plan;
}

/**
 * A linked task's status, priority or plan changed (lib/taskWrite patchTask,
 * issueSync, orgInit setTaskStatus, a create into a plan; callers gate on
 * movesCriticalPath): schedule the settle of every priority linking it
 * (settleLinkedTask), with its plan before and after the write. Where
 * priorities are off nothing is scheduled.
 */
export async function linkedTaskMoved(ctx: Ctx & { scheduler: any }, task: Pick<Task, "_id" | "workspace" | "plan_id">, updates: Record<string, any> = {}): Promise<void> {
  if (!task.workspace || !(await prioritiesOn(ctx, task.workspace))) return;
  const planIds = [...new Set([task.plan_id, updates.plan_id].filter(Boolean).map(String))];
  await ctx.scheduler.runAfter(0, internal.priorityTaskSettle.settleLinkedTask, { taskId: task._id, planIds: planIds as Id<"plans">[] });
}

/**
 * Settle every priority in a task's workspace that links it, directly or
 * through one of `planIds` (its plan before and after the change), whoever's
 * priority it is (workspacePriorities bounds the read).
 */
export async function settleLinkedTask(ctx: Ctx, taskId: Id<"tasks">, planIds: Id<"plans">[]): Promise<void> {
  const task: Task | null = await ctx.db.get(taskId);
  if (!task?.workspace) return;
  const plans = new Set<string>();
  for (const id of planIds) {
    const plan: Doc<"plans"> | null = await ctx.db.get(id);
    if (plan?.short_id) plans.add(plan.short_id);
  }
  const links = (p: Priority) => names(p, "task", task.short_id) || refsOf(p, "plan").some((r) => plans.has(r.id));
  for (const p of await workspacePriorities(ctx, task.workspace)) if (links(p)) await settleStatus(ctx, p._id);
}

// ── Links ───────────────────────────────────────────────────────────────────

/**
 * Who linked a session, weakest first: the pass (unmarked) and the classifier, alike; a known link; the person. A
 * classifier's filing is a first guess: the pass may move it, and the classifier itself never moves a filed session.
 */
const STRENGTH = { pass: 0, classifier: 0, link: 2, person: 3 } as const;
type LinkedBy = "link" | "classifier" | "pass";
const strengthOf = (by: Conv["priority_set_by"]) => STRENGTH[by ?? "pass"];

/**
 * Map a session to a priority in the session's own workspace, keeping both
 * priorities' session counts, and mark who linked it: a known link ("link"),
 * the classifier (priorityClassifier.ts), or the pass's strength (unmarked,
 * for a fork of a session the pass placed). Precedence: the person > a known
 * link > the classifier and the pass, alike, so a link never overwrites a
 * stronger one, the classifier maps only a session mapped nowhere, and the
 * pass moves a classifier's filing but never a link's (priorityPassRun
 * applyPlan). `teammate` lets a session map to a priority of someone else's
 * that its owner can read (linkFromStart judges that). Refused (false) for a
 * session the person placed, someone else's priority (without `teammate`), a
 * merged one, one the person said the session is not part of, or another
 * workspace, unless a link follows a parent the person filed there across
 * (`follows`, inheritLink) or the classifier files a private session onto its
 * owner's priority in the team it sits in (inOwnTeamFolder), marked
 * `priority_across` (prioritySessionVisibility placedAcrossWorkspaces). The
 * session's folder decides its workspace, so nothing else inferred crosses it:
 * not the pass, not a Start (decision qd7bn3m). A no-op when the session is
 * already there, linked the same way.
 */
export async function linkSession(ctx: Ctx, conv: Conv, priorityId: Id<"priorities">, by: LinkedBy = "link", { teammate = false, follows = false }: { teammate?: boolean; follows?: boolean } = {}): Promise<boolean> {
  if (strengthOf(conv.priority_set_by) > STRENGTH[by] || (by === "classifier" && conv.priority_id)) return false;
  if ((conv.priority_not ?? []).some((id) => String(id) === String(priorityId))) return false;
  const priority: Priority | null = await ctx.db.get(priorityId);
  if (!priority || priority.status === "merged" || (!teammate && String(priority.user_id) !== String(conv.user_id)) || !(await prioritiesOn(ctx, priority.workspace))) return false;
  const set_by = by === "pass" ? undefined : by;
  if (String(conv.priority_id ?? "") === String(priority._id) && (conv.priority_set_by ?? "pass") === by) return false;
  // Across workspaces (placedAcrossWorkspaces) only the owner's own session following a parent the person filed across,
  // or the classifier filing a private session onto a priority of the team it sits in (inOwnTeamFolder), onto a
  // priority in a workspace they still work in.
  const across = (await sessionVisibility(ctx).workspaceOf(conv)) !== priority.workspace;
  const mayCross = (by === "link" && follows) || (by === "classifier" && inOwnTeamFolder(conv, priority.workspace));
  if (across && (!mayCross || String(priority.user_id) !== String(conv.user_id) || !(await passOn(ctx, conv.user_id, priority.workspace)))) return false;
  await ctx.db.patch(conv._id, { priority_id: priority._id, priority_set_by: set_by, priority_across: across || undefined, priority_step_key: undefined });
  // A session still waiting to start takes its new priority's rank in the work queue.
  if (conv.start_queue_key !== undefined) await rerankQueued(ctx, conv._id);
  await moveSessionCount(ctx, conv.priority_id, priority._id);
  return true;
}

/**
 * A session `starter` started from a priority (dispatch createSession
 * `priority`): on a priority of their own, or a teammate's they can read
 * (lib/priorityAccess Reader.canRead). Either way it is a known link, which
 * the owner's pass leaves where it is (priorityPassRun applyPlan).
 */
export async function linkFromStart(ctx: Ctx, starter: Id<"users">, convId: Id<"conversations">, shortId: string): Promise<boolean> {
  const p: Priority | null = await ctx.db.query("priorities").withIndex("by_short_id", (q: any) => q.eq("short_id", shortId.trim().toLowerCase())).first();
  const conv: Conv | null = await ctx.db.get(convId);
  if (!p || !conv || String(conv.user_id) !== String(starter)) return false;
  if (String(p.user_id) === String(starter)) return linkSession(ctx, conv, p._id);
  if (!(await (await readerFor(ctx, starter)).canRead(p))) return false;
  return linkSession(ctx, conv, p._id, "link", { teammate: true });
}

/**
 * A session bound to a task (lib/taskOwner claimTaskOwnership, `cast task
 * start`): the first of its owner's priorities that links the task, directly
 * or through its plan, active ones first. Never a role's seat, a trigger's
 * run, a workflow's session or a subagent (linksFromWork): their work is not
 * the person's.
 */
export async function linkFromTask(ctx: Ctx, conv: Conv, task: Pick<Task, "short_id" | "plan_id">): Promise<boolean> {
  if (!linksFromWork(conv) || !(await prioritiesPossibleFor(ctx, conv))) return false;
  const p = await priorityLinking(ctx, conv.user_id, await sessionVisibility(ctx).workspaceOf(conv), task.short_id, task.plan_id);
  return p ? linkSession(ctx, conv, p._id) : false;
}

/** The first of the person's priorities in `workspace` that links the task or the plan, active ones first. */
async function priorityLinking(ctx: Ctx, userId: Id<"users">, workspace: string, taskShortId: string | undefined, planId: Id<"plans"> | undefined): Promise<Priority | null> {
  const own = await ownPriorities(ctx, userId, workspace);
  let planShortId: string | undefined;
  if (planId && own.some((p) => refsOf(p, "plan").length)) planShortId = ((await ctx.db.get(planId)) as Doc<"plans"> | null)?.short_id;
  return own.find((x) => names(x, "task", taskShortId)) ?? own.find((x) => names(x, "plan", planShortId)) ?? null;
}

/**
 * Whether a session the person starts on this task or plan (a task's Start, a
 * session composed from one) is theirs to file under a priority, rather than a
 * worker of the plan's creator session (lib/taskLaunch
 * resolveWorkerParentConversation): one of their priorities in the work's
 * workspace links the task or its plan. A worker's work is its parent's and no
 * priority lists it (priorityPassSchedule isWorker), so such a session starts
 * unnested and the task or plan it binds files it (linkFromTask, linkFromPlan).
 */
export async function startsOnPriority(ctx: Ctx, userId: Id<"users">, work: { task?: Pick<Task, "short_id" | "plan_id" | "workspace"> | null; planId?: Id<"plans"> }): Promise<boolean> {
  const planId = work.task?.plan_id ?? work.planId;
  const workspace = work.task?.workspace ?? (planId ? ((await ctx.db.get(planId)) as Doc<"plans"> | null)?.workspace : undefined);
  if (!workspace || !(await prioritiesOn(ctx, workspace))) return false;
  return !!(await priorityLinking(ctx, userId, workspace, work.task?.short_id, planId));
}

/**
 * A session bound to a plan (plans.bindSession) and mapped nowhere yet: the
 * first of its owner's priorities that links the plan. A session already
 * mapped keeps its mapping: a plan is a weaker sign than the link it has. As
 * for a task, only a session linksFromWork allows.
 */
export async function linkFromPlan(ctx: Ctx, conv: Conv, plan: Pick<Doc<"plans">, "short_id" | "status">): Promise<boolean> {
  if (conv.priority_id || plan.status === "abandoned" || !linksFromWork(conv) || !(await prioritiesPossibleFor(ctx, conv))) return false;
  const workspace = await sessionVisibility(ctx).workspaceOf(conv);
  const p = (await ownPriorities(ctx, conv.user_id, workspace)).find((x) => names(x, "plan", plan.short_id));
  return p ? linkSession(ctx, conv, p._id) : false;
}

/**
 * A fork or a handoff of `parentId`, the person's own thread going on, starts
 * under the parent's priority, as strongly as the parent holds it: the
 * person's placement or a known link becomes a known link, the classifier's
 * stays the classifier's, and the pass's stays the pass's to move. A worker
 * (`cast spawn --subagent`, a ship session, a Task-tool subagent) and a
 * workflow's station or run take nothing: priorities read only the places
 * the person types (personTyped), and the classifier asks about one once
 * they type there. A worker a person takes over (parent_released_at) is
 * their own thread from then, so it takes its parent's priority at the
 * takeover (lib/ownersChange writeOwnersChange).
 *
 * A peer (`peer`: a plain `cast spawn`, its own thread in the person's inbox)
 * usually carries on its spawner's work, but is sometimes a side quest the
 * spawner found on the way, so it takes the spawner's priority only as a
 * first guess, the classifier's strength at most: the pass moves it once the
 * person types there, and any explicit placement or task or plan link
 * overrides it.
 */
export async function inheritLink(ctx: Ctx, childId: Id<"conversations">, parentId: Id<"conversations"> | undefined, ownerId: Id<"users">, { peer = false }: { peer?: boolean } = {}): Promise<boolean> {
  // The flag first: with priorities on in none of the owner's workspaces, the parent is never read.
  if (!parentId || !(await prioritiesOn(ctx, `user:${ownerId}`))) return false;
  const parent: Conv | null = await ctx.db.get(parentId);
  if (!parent?.priority_id) return false;
  const child: Conv | null = await ctx.db.get(childId);
  if (!child) return false;
  if ((child.is_subagent && child.parent_released_at == null) || child.workflow_run_id || child.is_workflow_sub || child.is_workflow_primary || isRunLog(parent) || parent.is_workflow_sub) return false;
  if (peer && machineSession(child)) return false;
  const held = parent.priority_set_by === "person" || parent.priority_set_by === "link";
  const by: LinkedBy = held && !peer ? "link" : held || parent.priority_set_by === "classifier" ? "classifier" : "pass";
  return linkSession(ctx, child, parent.priority_id, by, { follows: !!parent.priority_across });
}
