// Which project a session works in (docs/architecture/session-projects.md).
//
// One home per fact: a session stores `project_id` only when a person or the
// project itself put it there (the composer's pick, a move, the project's
// default session). Everything else is derived here, at read time, by every
// reader (the inbox filter, the project page, the scope rules):
//
//   1. the session's own project_id;
//   2. the project of the task it is bound to (the task's own, else the
//      task's plan's), else of the plan it is bound to;
//   3. its parent's project: the session that started it (a worker, a spawn,
//      a fork), resolved by the same rule, so a project's workers and their
//      workers belong to it and follow it when the parent moves;
//   4. the project a repo link placed it in (`project_via_link`): the person's
//      opt-in "this project is this repo", which only places a session that
//      nothing above names. It ranks last, and below its parents' answers.
//
// The folder decides nothing: a project is a stream of work, not a checkout.

export type IdLike = { toString(): string } | string;

export interface SessionProjectRow {
  _id: IdLike;
  project_id?: IdLike | null;
  /** Set when `project_id` was put there by the repo link (at birth, or by its one-time move) rather than by a
   *  person's pick: the project then answers only when rules 2 and 3 name none. A pick or a move clears it. */
  project_via_link?: string | null;
  active_task_id?: IdLike | null;
  active_plan_id?: IdLike | null;
  parent_conversation_id?: IdLike | null;
  spawned_by_conversation_id?: IdLike | null;
}

export interface SessionProjectLookup<R extends SessionProjectRow> {
  session(id: string): R | null | undefined;
  /** The project of a task, or null when it has none or is unknown here. */
  taskProject(id: string): string | null | undefined;
  /** The plan a task is filed under, or null. */
  taskPlan(id: string): string | null | undefined;
  planProject(id: string): string | null | undefined;
}

type TaskPlanLookup = Pick<SessionProjectLookup<SessionProjectRow>, "taskProject" | "taskPlan" | "planProject">;

/** A task's project: its own, else its plan's (a task filed only under a plan). */
export function taskProjectId(taskId: string, lookup: TaskPlanLookup): string | null {
  const own = lookup.taskProject(taskId);
  if (own) return own;
  const plan = lookup.taskPlan(taskId);
  return (plan && lookup.planProject(plan)) || null;
}

/** The session this one inherits its project from: the parent link a worker
 *  or fork carries, else whoever spawned it. Broader than nesting
 *  (nestParentIdOf) on purpose: a plain spawn and a fork never nest, but both
 *  continue their starter's work. */
export function projectParentIdOf(conv: SessionProjectRow): string | null {
  return conv.parent_conversation_id?.toString() || conv.spawned_by_conversation_id?.toString() || null;
}

/** Rule 4: the project the repo link put the session in, or null. */
export function linkedSessionProjectId(conv: SessionProjectRow): string | null {
  return conv.project_id && conv.project_via_link ? conv.project_id.toString() : null;
}

/** Rules 1 and 2: the project a session names for itself, without its parents and without a repo link. */
export function ownSessionProjectId(conv: SessionProjectRow, lookup: TaskPlanLookup): string | null {
  if (conv.project_id && !conv.project_via_link) return conv.project_id.toString();
  if (conv.active_task_id) {
    const p = taskProjectId(conv.active_task_id.toString(), lookup);
    if (p) return p;
  }
  if (conv.active_plan_id) {
    const p = lookup.planProject(conv.active_plan_id.toString());
    if (p) return p;
  }
  return null;
}

/** A chain longer than this is a cycle or corrupt data, never a real tree. */
export const SESSION_PROJECT_MAX_DEPTH = 32;

/** The project a session works in, or null. A parent missing from the lookup
 *  ends the walk with no answer rather than a guess: the repo link, which
 *  ranks below the parents, is not applied to a chain whose top is unknown. */
export function sessionProjectId<R extends SessionProjectRow>(
  conv: R,
  lookup: SessionProjectLookup<R>,
  // Answers already found in this pass, by session id. A caller resolving
  // many rows at once (every session in a store) passes one map, so a child
  // takes its parent's answer instead of walking the chain again.
  memo?: Map<string, string | null>,
): string | null {
  const path: R[] = [];
  const seen = new Set<string>();
  let cur: R | null | undefined = conv;
  let found: string | null = null;
  let stopped = false;
  let unknownTop = false;
  while (cur && seen.size < SESSION_PROJECT_MAX_DEPTH) {
    const id = cur._id.toString();
    if (seen.has(id)) return null;
    if (memo?.has(id)) {
      found = memo.get(id)!;
      stopped = true;
      break;
    }
    seen.add(id);
    path.push(cur);
    if (ownSessionProjectId(cur, lookup)) {
      stopped = true;
      break;
    }
    const parentId = projectParentIdOf(cur);
    cur = parentId ? lookup.session(parentId) : null;
    if (parentId && !cur) unknownTop = true;
  }
  // A cycle, or the depth cap, answers only for the row asked about, and is not kept.
  if (cur && !stopped) return null;
  // Settle from the top down: a row's answer is its own, else its parent's,
  // else the project its repo link put it in.
  let value = found;
  for (let i = path.length - 1; i >= 0; i--) {
    const node = path[i];
    value = ownSessionProjectId(node, lookup) ?? value ?? (unknownTop ? null : linkedSessionProjectId(node));
    // An answer cut short by an unknown parent is not the row's own, so it is not kept.
    if (memo && !(unknownTop && value === null)) memo.set(node._id.toString(), value);
  }
  return value;
}
