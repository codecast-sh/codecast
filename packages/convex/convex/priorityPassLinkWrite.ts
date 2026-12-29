// A pass's links, written (pl-1199): the tasks and plans a plan gives each
// priority, the tiers of its tasks, and the tasks it makes, held to what the
// owner's other priorities hold (heldElsewhere). priorityPassRun writePlan calls
// it once the plan's merges and unlinks are in.

import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { parseWorkspaceKey } from "./lib/accessKeys";
import { addRefs, linkedTasks, refsOf, settleLater } from "./lib/priorityLinks";
import { passMayTier, tierPriority } from "./lib/priorityTaskTier";
import { patchTask } from "./lib/taskWrite";
import { bySystem, recordTaskChange } from "./lib/taskHistory";
import { createTaskAs } from "./tasks";
import { isTeamMember } from "./privacy";
import { sessionRun } from "./lib/prioritySessionGate";
import { sameTitle, type PriorityLinks } from "./lib/priorityPass";
import { passHeld } from "./lib/priorityPassHeld";
import { PRIORITY_NEW_TASKS_MAX, type PriorityLinkRef } from "@codecast/shared/contracts/priorities";

/** The workspace a new task goes to, as createTaskAs names it. */
function taskWorkspace(workspace: string): { workspace: "team"; team_id: Id<"teams"> } | { workspace: "personal" } {
  const ws = parseWorkspaceKey(workspace);
  return ws?.type === "team" ? { workspace: "team", team_id: ws.teamId } : { workspace: "personal" };
}

/** Whether the pass leaves the row alone (lib/priorityPass passHeld), as it stands now: an orchestrator may have started since the pass read it. */
export const heldNow = async (ctx: { db: any }, p: Doc<"priorities">): Promise<boolean> => passHeld(p) || (await sessionRun(ctx, p));

/** The most of the owner's priorities of each status heldElsewhere reads, the most recently active first: settleLinkedTask's workspace bounds, and as many set aside. */
const HELD_READ = { active: 300, evaluating: 100, quiet: 300, done: 100, set_aside: 100 } as const;

/**
 * The tasks and plans ("task:ct-1", "plan:pl-2") the owner's priorities in a
 * workspace hold against the pass, each with the priority holding it: every
 * one a person or a link put there, and every one on a held
 * priority (heldNow). Read from the rows (refsOf, so milestones the backfill
 * has not reached count), not the pass's input, which shows each priority's
 * newest links only and leaves out long-finished ones. linkWork judges the
 * same from the input; writeLinks holds to this.
 */
export async function heldElsewhere(ctx: MutationCtx, userId: Id<"users">, workspace: string): Promise<Map<string, Id<"priorities">>> {
  const held = new Map<string, Id<"priorities">>();
  for (const [status, n] of Object.entries(HELD_READ)) {
    const rows: Doc<"priorities">[] = await ctx.db.query("priorities")
      .withIndex("by_user_workspace_status_active", (q: any) => q.eq("user_id", userId).eq("workspace", workspace).eq("status", status))
      .order("desc").take(n);
    for (const p of rows) {
      const all = await heldNow(ctx, p);
      for (const r of refsOf(p)) if (all || r.by !== "pass") held.set(`${r.kind}:${r.id}`, p._id);
    }
  }
  return held;
}

/**
 * One priority's links from a pass (lib/priorityPass linkWork): its tasks and
 * plans in its workspace as refs by "pass" (one already there keeps who linked
 * it), each open task's own priority set by
 * the tier the reply gave it where the pass may (lib/priorityTaskTier
 * passMayTier), and the new tasks, made for the
 * person, high when critical and medium otherwise, unless the priority holds a
 * task with that title already. Never a task's title, description or status.
 * Then its linked tasks settle its status. Nothing for a held priority
 * (heldNow), and no new task for one they snoozed or one that is
 * done (the pass's done too). Nothing another of the owner's priorities
 * holds (heldElsewhere), nor a task inside a plan one holds, is linked here or
 * re-tiered. A task of a plan this priority links (or links now) is tiered
 * without a ref of its own: the plan puts it on the path. No task is made
 * for one in a team its owner has left. Returns how many tasks it made.
 */
export async function writeLinks(ctx: MutationCtx, userId: Id<"users">, priorityId: Id<"priorities"> | null, links: PriorityLinks, held: Map<string, Id<"priorities">>): Promise<number> {
  const row: Doc<"priorities"> | null = priorityId ? await ctx.db.get(priorityId) : null;
  if (!row || row.status === "merged" || (await heldNow(ctx, row))) return 0;
  const elsewhere = (kind: "task" | "plan", id: string) => {
    const at = held.get(`${kind}:${id}`);
    return !!at && String(at) !== String(row._id);
  };
  const refs: PriorityLinkRef[] = [];
  const have = new Set((await linkedTasks(ctx, row)).map((t) => sameTitle(t.title)));
  // The plans it links, those it had and those this pass gives it.
  const planRefs: PriorityLinkRef[] = [];
  for (const id of links.plans) {
    const plan: Doc<"plans"> | null = await ctx.db.query("plans").withIndex("by_short_id", (q: any) => q.eq("short_id", id)).first();
    if (plan && plan.workspace === row.workspace && !elsewhere("plan", id)) planRefs.push({ kind: "plan", id, by: "pass" });
  }
  const viaPlans = new Set([...refsOf(row), ...planRefs].filter((r) => r.kind === "plan").map((r) => r.id));
  for (const { id, critical } of links.tasks) {
    const task: Doc<"tasks"> | null = await ctx.db.query("tasks").withIndex("by_short_id", (q: any) => q.eq("short_id", id)).first();
    if (!task || task.workspace !== row.workspace || elsewhere("task", id)) continue;
    // A task inside a plan another priority holds is held with it.
    const inPlan: Doc<"plans"> | null = task.plan_id ? await ctx.db.get(task.plan_id) : null;
    if (inPlan && elsewhere("plan", inPlan.short_id)) continue;
    // A task of a plan it links is on its path through the plan: tiered, never linked again by itself.
    if (!(inPlan && viaPlans.has(inPlan.short_id))) refs.push({ kind: "task", id, by: "pass" });
    have.add(sameTitle(task.title));
    const priority = tierPriority(task.priority, critical);
    // Only an open task: re-tiering a closed one rewrites its record and can move its priority's finish time.
    if (!priority || task.status === "done" || task.status === "dropped" || !(await passMayTier(ctx, task, row.user_id))) continue;
    await patchTask(ctx, task, { priority, updated_at: Date.now() });
    await recordTaskChange(ctx, task._id, bySystem, [["priority", task.priority, priority]]);
  }
  refs.push(...planRefs);
  let made = 0;
  // No new task for one asleep, nor one done: work past done is a new priority.
  const closed = (row.snoozed_until ?? 0) > Date.now() || row.status === "done";
  // createTaskAs refuses a team the owner left, which would fail the whole plan: its tasks wait, the rest is written.
  const ws = parseWorkspaceKey(row.workspace);
  const left = !closed && links.new_tasks.length > 0 && ws?.type === "team" && !(await isTeamMember(ctx, userId, ws.teamId));
  if (left) console.log(`priorityPass ${row.short_id}: made no task for it, its owner is not in its team`);
  for (const t of closed || left ? [] : links.new_tasks.slice(0, PRIORITY_NEW_TASKS_MAX)) {
    if (have.has(sameTitle(t.title))) continue;
    have.add(sameTitle(t.title));
    const { short_id } = await createTaskAs(ctx, userId, { title: t.title, priority: t.critical ? "high" : "medium", assignee: "me", ...taskWorkspace(row.workspace) }, { source: "priority_pass" });
    refs.push({ kind: "task", id: short_id, by: "pass" });
    made++;
  }
  if (!(await addRefs(ctx, row._id, refs, { later: true }))) await settleLater(ctx, row._id);
  return made;
}
