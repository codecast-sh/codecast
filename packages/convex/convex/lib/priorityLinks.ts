// What ties work to a priority without waiting for the pass, and the one
// place its status follows its work (pl-1199).
//
// The critical path: a priority's linked tasks (its `refs` of kind task, and
// every task of the plans in its `refs`) of priority urgent or high, canceled
// ones aside (shared/contracts/priorities criticalPath). settleStatus reads
// them and writes the counts, and the status they give: done once it has one
// and every one is done, at the last one's done time; active again once one
// reopens or a new one joins. It runs whenever a linked task's status,
// priority or plan changes (linkedTaskMoved, from every task write) and
// whenever a priority's links change. A done or set aside the person set
// stands.
//
// Links: a session gets priority_id when it is created or bound to a task or
// plan a priority links, and the session counts follow
// (lib/prioritySessionCount). A link is only ever to the session owner's own
// priority in the session's own workspace, the one the pass would map it in,
// and, as for the pass, never moves a session the person placed, or onto a
// priority they said it is not part of.
//
// Every read is an index lookup: the records' linked sessions, and the
// newest OWN_READ priorities of the people concerned, read once per person
// and workspace per mutation.

import type { Doc, Id } from "../_generated/dataModel";
import { isRunLog } from "@codecast/shared/contracts";
import { criticalPath, lastPriorityKey, pathStatus, type CriticalPath, type PriorityLinkRef } from "@codecast/shared/contracts/priorities";
import { activeGroup } from "./priorityGroup";
import { sessionVisibility } from "./prioritySessionVisibility";
import { moveSessionCount } from "./prioritySessionCount";
import { machineSession, passOn, prioritiesOn, prioritiesPossibleFor } from "./priorityPassSchedule";
import { readerFor } from "./priorityAccess";
import { rerankQueued } from "./startQueueRank";

type Ctx = { db: any };
type Priority = Doc<"priorities">;
type Conv = Doc<"conversations">;
type Task = Doc<"tasks">;

/** A session a task or plan may link: never a role's seat, a trigger's run, a workflow's session or any subagent, a spawned worker included. */
const linksFromWork = (conv: Conv): boolean => !machineSession(conv) && !conv.is_subagent;

/** The most of one person's priorities in one workspace a hook reads, the most recently active first. */
const OWN_READ = 100;
/** The most sessions linked to one task a hook follows to their owners. */
const LINKED_SESSIONS = 20;
/** The most tasks of one linked plan the critical path reads. */
export const PLAN_TASKS_READ = 200;

/** A priority's links, of one kind or all. */
export const refsOf = (p: Pick<Priority, "refs">, kind?: PriorityLinkRef["kind"]): PriorityLinkRef[] => (p.refs ?? []).filter((r) => !kind || r.kind === kind);

const names = (p: Pick<Priority, "refs">, kind: PriorityLinkRef["kind"], id: string | undefined) => !!id && refsOf(p, kind).some((r) => r.id === id);

/**
 * One read per (person, workspace) for the length of a mutation, so a cascade
 * closing fifty tasks reads each owner's priorities once. Callers use only
 * what a mutation's own writes here never change (ids, owner, workspace,
 * status, refs); settleStatus re-reads the row it writes.
 */
const ownReads = new WeakMap<object, Map<string, Promise<Priority[]>>>();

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
      // Active ones first, each group most recently active first.
      .then((rows: Priority[]) => rows.filter((p) => p.status !== "merged").sort((a, b) => Number(b.status === "active") - Number(a.status === "active"))));
  }
  return reads.get(key)!;
}

/** The most of one workspace's active priorities, every member's, a task hook reads. */
const WORKSPACE_ACTIVE_READ = 300;
const workspaceReads = new WeakMap<object, Map<string, Promise<Priority[]>>>();

/**
 * Every member's active priorities in one workspace, the most recently active
 * first, once per mutation. Bounded: a workspace holds a handful of active
 * priorities per member (tens in all), and WORKSPACE_ACTIVE_READ caps it. No
 * index reaches a priority's refs, and a task filed for someone else (`cast
 * task create --under pri-N`) is one its owner neither filed nor linked a
 * session to, so only this read finds it. Read only for a task pulled from a
 * call (Scribe's case): the read conflicts with every pass writing a priority
 * in the workspace, and any other task on a teammate's priority is caught by
 * its owner's next pass.
 */
function workspaceActivePriorities(ctx: Ctx, workspace: string): Promise<Priority[]> {
  let reads = workspaceReads.get(ctx.db);
  if (!reads) workspaceReads.set(ctx.db, (reads = new Map()));
  if (!reads.has(workspace)) {
    reads.set(workspace, ctx.db
      .query("priorities")
      .withIndex("by_workspace_status_active", (q: any) => q.eq("workspace", workspace).eq("status", "active"))
      .order("desc")
      .take(WORKSPACE_ACTIVE_READ));
  }
  return reads.get(workspace)!;
}

/** The sessions behind these ids, at most LINKED_SESSIONS of them. */
async function sessionsOf(ctx: Ctx, ids: Array<Id<"conversations"> | undefined>): Promise<Conv[]> {
  const out: Conv[] = [];
  for (const id of [...new Set(ids.filter(Boolean).map(String))].slice(0, LINKED_SESSIONS)) {
    const conv: Conv | null = await ctx.db.get(id as Id<"conversations">);
    if (conv) out.push(conv);
  }
  return out;
}

// ── The critical path ──────────────────────────────────────────────────────

const taskByShortId = (ctx: Ctx, shortId: string): Promise<Task | null> => ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", shortId)).first();
const planByShortId = (ctx: Ctx, shortId: string): Promise<Doc<"plans"> | null> => ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", shortId)).first();

/**
 * Every task a priority links, each once: its task refs, then the tasks of its
 * plan refs (at most PLAN_TASKS_READ a plan), only those in its own workspace.
 */
export async function linkedTasks(ctx: Ctx, p: Pick<Priority, "refs" | "workspace">): Promise<Task[]> {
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

/** A priority's critical path, read from its linked tasks. */
export async function criticalPathOf(ctx: Ctx, p: Pick<Priority, "refs" | "workspace">): Promise<CriticalPath> {
  return criticalPath(await linkedTasks(ctx, p));
}

/**
 * Bring a priority in line with its critical path: its counts, and its status
 * (pathStatus): done when its last critical task finished, at that task's
 * time; active again when one reopened or a new one joined. Done keeps its
 * place, so a task closed and reopened moments later puts it back where it
 * was; only once the pass has since ended that place does it come back after
 * every active one. Never a set-aside, merged, or person-held status.
 */
export async function settleStatus(ctx: Ctx, priorityId: Id<"priorities">): Promise<void> {
  const p: Priority | null = await ctx.db.get(priorityId);
  if (!p || p.status === "merged") return;
  const path = await criticalPathOf(ctx, p);
  const counts = path.done !== (p.critical_done ?? 0) || path.total !== (p.critical_total ?? 0) ? { critical_done: path.done, critical_total: path.total } : {};
  const next = pathStatus(p, path);
  const now = Date.now();
  if (next === "done") await ctx.db.patch(p._id, { ...counts, status: "done", done_at: path.done_at ?? now, updated_at: now });
  else if (next === "active") {
    const placed = p.person_pos != null || p.ai_rank != null;
    const ai_rank = placed ? p.ai_rank : lastPriorityKey(await activeGroup(ctx, p.user_id, p.workspace));
    await ctx.db.patch(p._id, { ...counts, status: "active", done_at: undefined, ai_rank, updated_at: now });
  } else if (Object.keys(counts).length) await ctx.db.patch(p._id, { ...counts, updated_at: now });
}

/** Add task and plan refs to a priority, each once (one already there keeps who linked it), then settle it. Returns whether any was new. */
export async function addRefs(ctx: Ctx, priorityId: Id<"priorities">, refs: ReadonlyArray<PriorityLinkRef>): Promise<boolean> {
  const p: Priority | null = await ctx.db.get(priorityId);
  if (!p) return false;
  const fresh = refs.filter((r, i) => !names(p, r.kind, r.id) && refs.findIndex((x) => x.kind === r.kind && x.id === r.id) === i);
  if (!fresh.length) return false;
  await ctx.db.patch(p._id, { refs: [...refsOf(p), ...fresh], updated_at: Date.now() });
  await settleStatus(ctx, p._id);
  return true;
}

/** The write moves a task's critical path: its status to or from done or dropped, its priority, or its plan. */
export function movesCriticalPath(task: { status?: string; priority?: string; plan_id?: unknown }, updates: Record<string, any>): boolean {
  const terminal = (s: string | undefined) => s === "done" || s === "dropped";
  const status = "status" in updates && updates.status !== task.status && (terminal(updates.status) || terminal(task.status));
  const priority = "priority" in updates && updates.priority !== task.priority;
  const plan = "plan_id" in updates && String(updates.plan_id ?? "") !== String(task.plan_id ?? "");
  return status || priority || plan;
}

/**
 * A linked task's status, priority or plan changed (lib/taskWrite patchTask,
 * issueSync, orgInit setTaskStatus): every priority linking it, directly or
 * through its plan (before or after the write), among the priorities of its
 * owner and of the people whose sessions link it, and, for a task pulled from
 * a call, among every active priority there, in the task's workspace, settles.
 */
export async function linkedTaskMoved(ctx: Ctx, task: Pick<Task, "_id" | "short_id" | "user_id" | "workspace" | "conversation_ids" | "created_from_conversation" | "from_call" | "plan_id">, updates: Record<string, any> = {}): Promise<void> {
  const workspace = task.workspace;
  if (!workspace || !(await prioritiesOn(ctx, workspace))) return;
  const planIds = [...new Set([task.plan_id, updates.plan_id].filter(Boolean).map(String))];
  const plans = new Set<string>();
  for (const id of planIds) {
    const plan: Doc<"plans"> | null = await ctx.db.get(id as Id<"plans">);
    if (plan?.short_id) plans.add(plan.short_id);
  }
  const links = (p: Priority) => names(p, "task", task.short_id) || refsOf(p, "plan").some((r) => plans.has(r.id));
  const rail: Array<{ conversation_id: Id<"conversations"> }> = await ctx.db
    .query("entity_conversations")
    .withIndex("by_entity", (q: any) => q.eq("entity_type", "task").eq("entity_id", String(task._id)))
    .take(LINKED_SESSIONS);
  const sessions = await sessionsOf(ctx, [...(task.conversation_ids ?? []), task.created_from_conversation, ...rail.map((r) => r.conversation_id)]);
  const linking = new Map<string, Id<"priorities">>();
  for (const user of new Set([task.user_id, ...sessions.map((c) => c.user_id)].map(String))) {
    for (const p of await ownPriorities(ctx, user as Id<"users">, workspace)) if (links(p)) linking.set(String(p._id), p._id);
  }
  // A task pulled from a call: anyone else's active priority here that links it.
  for (const p of task.from_call ? await workspaceActivePriorities(ctx, workspace) : []) if (links(p)) linking.set(String(p._id), p._id);
  for (const id of linking.values()) await settleStatus(ctx, id);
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
 * workspace, unless the classifier files the owner's own session there, or a
 * link follows a parent filed there across (`follows`, inheritLink), marked
 * `priority_across` (prioritySessionVisibility placedAcrossWorkspaces). A
 * Start never crosses: it keeps the folder's privacy (decision qd7bn3m). A
 * no-op when the session is already there, linked the same way.
 */
export async function linkSession(ctx: Ctx, conv: Conv, priorityId: Id<"priorities">, by: LinkedBy = "link", { teammate = false, follows = false }: { teammate?: boolean; follows?: boolean } = {}): Promise<boolean> {
  if (strengthOf(conv.priority_set_by) > STRENGTH[by] || (by === "classifier" && conv.priority_id)) return false;
  if ((conv.priority_not ?? []).some((id) => String(id) === String(priorityId))) return false;
  const priority: Priority | null = await ctx.db.get(priorityId);
  if (!priority || priority.status === "merged" || (!teammate && String(priority.user_id) !== String(conv.user_id)) || !(await prioritiesOn(ctx, priority.workspace))) return false;
  const set_by = by === "pass" ? undefined : by;
  if (String(conv.priority_id ?? "") === String(priority._id) && (conv.priority_set_by ?? "pass") === by) return false;
  // Across workspaces (placedAcrossWorkspaces) only the owner's own session, filed by the classifier or following a parent
  // filed across, onto a priority in a workspace they still work in.
  const across = (await sessionVisibility(ctx).workspaceOf(conv)) !== priority.workspace;
  if (across && ((by !== "classifier" && !(by === "link" && follows)) || String(priority.user_id) !== String(conv.user_id) || !(await passOn(ctx, conv.user_id, priority.workspace)))) return false;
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
  const workspace = await sessionVisibility(ctx).workspaceOf(conv);
  const own = await ownPriorities(ctx, conv.user_id, workspace);
  let planShortId: string | undefined;
  if (task.plan_id && own.some((p) => refsOf(p, "plan").length)) planShortId = ((await ctx.db.get(task.plan_id)) as Doc<"plans"> | null)?.short_id;
  const p = own.find((x) => names(x, "task", task.short_id)) ?? own.find((x) => names(x, "plan", planShortId));
  return p ? linkSession(ctx, conv, p._id) : false;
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
 * they type there.
 */
export async function inheritLink(ctx: Ctx, childId: Id<"conversations">, parentId: Id<"conversations"> | undefined, ownerId: Id<"users">): Promise<boolean> {
  // The flag first: with priorities on in none of the owner's workspaces, the parent is never read.
  if (!parentId || !(await prioritiesOn(ctx, `user:${ownerId}`))) return false;
  const parent: Conv | null = await ctx.db.get(parentId);
  if (!parent?.priority_id) return false;
  const child: Conv | null = await ctx.db.get(childId);
  if (!child) return false;
  if (child.is_subagent || child.workflow_run_id || child.is_workflow_sub || child.is_workflow_primary || isRunLog(parent) || parent.is_workflow_sub) return false;
  const by: LinkedBy = parent.priority_set_by === "person" || parent.priority_set_by === "link" ? "link" : parent.priority_set_by === "classifier" ? "classifier" : "pass";
  return linkSession(ctx, child, parent.priority_id, by, { follows: !!parent.priority_across });
}
