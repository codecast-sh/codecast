// The Shepherd line on a task (docs/architecture/task-shepherd.md): a session of the person's hears the answer on the
// task. setTaskShepherd paints the line at once and rides `dispatch` to the side effect of the same name
// (convex dispatchSettings.ts, then taskShepherd.set), which checks the session is theirs, that they can open the task
// and that no teammate already has it. The server's answer reaches the row through the feed (hooks/useSyncTaskShepherd),
// so what the paint cannot know (the state, what waits) is the server's to say.
//
// setTaskShepherd and tellTaskShepherd hand their caller the server's answer: a refusal (a teammate has the shepherd) comes
// back as a rejection, and the caller puts the row back with restoreTaskShepherd. That is an action, not a local write: a follower window's paint reached its host as a mut, so the put-back has to reach it the same way (the server ignores it).
//
// Spread into the store (inboxStore), so it gains this without a line of its own.
import { action, asyncAction } from "./mutativeMiddleware";

export interface TaskShepherdSliceActions {
  /** Turn the shepherd on for one of the person's sessions, or off. `session` is the title and short id the line shows until the server answers. Rejects when the server refuses. */
  setTaskShepherd: (taskId: string, conversationId: string | undefined, enabled: boolean, session?: { title?: string; short_id?: string }) => Promise<unknown>;
  /** A press on what the shepherd kept: one comment, the changes no comment carries, or (no pick) everything. Rejects when the server refuses. */
  tellTaskShepherd: (taskId: string, pick?: { comment_id?: string; changes?: boolean }) => Promise<unknown>;
  /** Put a row back as it was (the server refused the write that changed it). A follower's put-back reaches its host too. */
  restoreTaskShepherd: (taskId: string, row: unknown) => void;
}

export function createTaskShepherdSlice() {
  return {
    setTaskShepherd: asyncAction(function (this: any, taskId: string, conversationId: string | undefined, enabled: boolean, session?: { title?: string; short_id?: string }) {
      const rows = this.taskShepherds;
      const row = rows[taskId];
      if (!enabled) {
        if (row) Object.assign(row, { enabled: false, off_reason: "person", state: "off", waiting: 0, kept: undefined });
        return;
      }
      if (!conversationId) return;
      rows[taskId] = { ...(row ?? {}), _id: taskId, task_id: taskId, enabled: true, mine: true, off_reason: undefined, state: "idle", waiting: 0, kept: undefined, per_hour: row?.per_hour ?? 6, session: { id: conversationId, ...session } };
    }),
    tellTaskShepherd: asyncAction(function (this: any, taskId: string, pick?: { comment_id?: string; changes?: boolean }) {
      const row = this.taskShepherds[taskId];
      if (!row?.enabled || !row.mine || !row.kept?.length) return;
      // What was pressed now waits for the next message, and the rest stays kept.
      const chosen = (k: { comment_id?: string }) => (pick?.comment_id ? k.comment_id === pick.comment_id : pick?.changes ? !k.comment_id : true);
      const moved = row.kept.filter(chosen).length;
      if (!moved) return;
      const rest = row.kept.filter((k: { comment_id?: string }) => !chosen(k));
      Object.assign(row, { waiting: (row.waiting ?? 0) + moved, kept: rest.length ? rest : undefined, ...(row.state === "idle" || row.state === "told" ? { state: "waiting" } : {}) });
    }),
    restoreTaskShepherd: action(function (this: any, taskId: string, row: unknown) {
      if (row === undefined || row === null) delete this.taskShepherds[taskId];
      else this.taskShepherds[taskId] = row;
    }),
  };
}
