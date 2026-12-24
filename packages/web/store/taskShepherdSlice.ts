// The Shepherd line on a task (docs/architecture/task-shepherd.md): a session of the person's hears the answer on the
// task. setTaskShepherd paints the line at once and rides `dispatch` to the side effect of the same name
// (convex dispatchSettings.ts, then taskShepherd.set), which checks the session is theirs and that they can open the task.
// The server's answer reaches the row through the feed (hooks/useSyncTaskShepherd), so what the paint cannot know (the
// state, what waits) is the server's to say.
//
// Spread into the store (inboxStore), so it gains this without a line of its own.
import { action } from "./mutativeMiddleware";

export interface TaskShepherdSliceActions {
  /** Turn the shepherd on for one of the person's sessions, or off. `session` is the title and short id the line shows until the server answers. */
  setTaskShepherd: (taskId: string, conversationId: string | undefined, enabled: boolean, session?: { title?: string; short_id?: string }) => void;
}

export function createTaskShepherdSlice() {
  return {
    setTaskShepherd: action(function (this: any, taskId: string, conversationId: string | undefined, enabled: boolean, session?: { title?: string; short_id?: string }) {
      const rows = this.taskShepherds;
      const row = rows[taskId];
      if (!enabled) {
        if (row) Object.assign(row, { enabled: false, off_reason: "person", state: "off", waiting: 0 });
        return;
      }
      if (!conversationId) return;
      rows[taskId] = { ...(row ?? {}), _id: taskId, task_id: taskId, enabled: true, mine: true, off_reason: undefined, state: "idle", waiting: 0, per_hour: row?.per_hour ?? 6, session: { id: conversationId, ...session } };
    }),
  };
}
