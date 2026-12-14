import { WORKING_SET_RECENCY_MS } from "@codecast/shared/contracts";
import { sessionOwnsTask } from "./liveEntities";

/** What one press does for a task: nothing while a session is live (it holds
 *  the task), Resume when the last session finished and the viewer runs it,
 *  else Start. Done, dropped and line-problem tasks take neither: a line
 *  problem is run by its line (learning-loop.md LL5). */
export type TaskSessionAction = "start" | "resume" | null;

/** `hidden`: the server will not show the viewer this session (a teammate's
 *  private one, or deleted), so it neither holds the task nor gets a chip.
 *  `filer`: the session filed the task and does not work it (see
 *  filerWorksTask), so it is shown but neither holds nor resumes the task. */
export type TaskSessionRead = { _id: string; live: boolean; updated: number; own: boolean; messages: number; agentType?: string; hidden?: boolean; filer?: boolean };

/** Whether the session that filed a task also works it. An agent's follow-ups
 *  link the session that filed them, but filing is not working: a follow-up
 *  it only filed stays open or in the backlog. It works the task once the task
 *  is bound to it (the page's own rule, sessionOwnsTask) or the task has moved
 *  on to in progress or in review, which agents often do without binding. */
export function filerWorksTask(
  task: { _id?: string; status?: string | null; created_from_conversation?: string | null; linked_conversations?: Array<{ _id: string; is_owner?: boolean }> | null },
  originRow: { active_task?: { _id: string } | null } | null | undefined,
): boolean {
  if (task.status === "in_progress" || task.status === "in_review") return true;
  const origin = task.created_from_conversation ? String(task.created_from_conversation) : null;
  const snapshot = task.linked_conversations?.find((c) => String(c._id) === origin) ?? {};
  return sessionOwnsTask(snapshot, originRow, task._id ? String(task._id) : null);
}

/** Whether a session still holds its task. A sleeping session does (its
 *  status stays "active"), but one untouched past the inbox working set's
 *  recency has left every inbox: an "active" status that old is a session
 *  that never closed, not one at work. A row with no timestamp (the store's
 *  seed before the server answers) is unknown, not old: it holds the task,
 *  so the button never offers a second agent beside a running one. */
export function sessionHoldsTask(status: string | undefined, updatedAt: number | undefined, now: number): boolean {
  if (status !== "active") return false;
  return !updatedAt || now - updatedAt < WORKING_SET_RECENCY_MS;
}

/** The task's sessions as a surface shows them: the one it just started or
 *  resumed (`pressedId`) counts as live and yours before its row says so;
 *  hidden ones drop out; the sessions working it first (live first, then most
 *  recent), the filer that only filed it (`filerId`) after them. `settled`
 *  once every session has been read, since an unread one may be the live one. */
export function orderTaskSessions(ids: string[], reads: Record<string, TaskSessionRead>, pressedId: string | null, filerId: string | null = null): { sessions: TaskSessionRead[]; settled: boolean } {
  const sessions = ids
    .map((id): TaskSessionRead => (id === pressedId
      ? { ...(reads[id] ?? { _id: id, messages: 0 }), own: true, live: true, updated: Infinity, hidden: false }
      : reads[id] ?? { _id: id, live: false, updated: 0, own: false, messages: 0 }))
    .filter((s) => !s.hidden)
    .map((s) => (s._id === filerId && s._id !== pressedId ? { ...s, filer: true } : s))
    .sort((a, b) => Number(!!a.filer) - Number(!!b.filer) || Number(b.live) - Number(a.live) || b.updated - a.updated);
  return { sessions, settled: ids.every((id) => id === pressedId || id in reads) };
}

/** `top` is the first session working the task (orderTaskSessions puts a
 *  filer that only filed it last); a filer never holds or resumes it. */
export function taskSessionAction(
  task: { status?: string | null; cause?: unknown } | null | undefined,
  top: TaskSessionRead | null | undefined,
): TaskSessionAction {
  if (!task || task.status === "done" || task.status === "dropped" || task.cause) return null;
  if (top?.filer) top = null;
  if (top?.live) return null;
  // A session with no messages never started an agent, so there is nothing to resume.
  if (top && top.own && top.messages > 0) return "resume";
  return "start";
}
