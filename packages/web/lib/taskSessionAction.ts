import { WORKING_SET_RECENCY_MS } from "@codecast/shared/contracts";

/** What one press does for a task: nothing while a session is live (it holds
 *  the task), Resume when the last session finished and the viewer runs it,
 *  else Start. Done, dropped and line-problem tasks take neither: a line
 *  problem is run by its line (learning-loop.md LL5). */
export type TaskSessionAction = "start" | "resume" | null;

/** `hidden`: the server will not show the viewer this session (a teammate's
 *  private one, or deleted), so it neither holds the task nor gets a chip. */
export type TaskSessionRead = { _id: string; live: boolean; updated: number; own: boolean; messages: number; agentType?: string; hidden?: boolean };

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
 *  hidden ones drop out; live first, then most recent. `settled` once every
 *  session has been read, since an unread one may be the live one. */
export function orderTaskSessions(ids: string[], reads: Record<string, TaskSessionRead>, pressedId: string | null): { sessions: TaskSessionRead[]; settled: boolean } {
  const sessions = ids
    .map((id): TaskSessionRead => (id === pressedId
      ? { ...(reads[id] ?? { _id: id, messages: 0 }), own: true, live: true, updated: Infinity, hidden: false }
      : reads[id] ?? { _id: id, live: false, updated: 0, own: false, messages: 0 }))
    .filter((s) => !s.hidden)
    .sort((a, b) => Number(b.live) - Number(a.live) || b.updated - a.updated);
  return { sessions, settled: ids.every((id) => id === pressedId || id in reads) };
}

export function taskSessionAction(
  task: { status?: string | null; cause?: unknown } | null | undefined,
  top: TaskSessionRead | null | undefined,
): TaskSessionAction {
  if (!task || task.status === "done" || task.status === "dropped" || task.cause) return null;
  if (top?.live) return null;
  // A session with no messages never started an agent, so there is nothing to resume.
  if (top && top.own && top.messages > 0) return "resume";
  return "start";
}
