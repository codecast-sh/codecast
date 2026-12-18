// A session on a task with every pick a new session offers (agent, effort,
// machine, checkout, sharing, ship it): the new-session composer, opened bound
// to the task and typed with "Let's do this task <id>", the way a compose link
// to a task opens it (hooks/useComposeLink). The palette's Start agent run and
// the Start button's caret open it; the one-click Start stays the quick path.
import { useInboxStore } from "../store/inboxStore";
import { draftForTask } from "./composeLink";
import { pathOnMyMachines } from "./machinePicker";
import { workspaceStartFolderInStore } from "./priorityStartFolder";

export type ComposeTask = {
  _id: string;
  short_id: string;
  title?: string;
  status?: string;
  project_path?: string | null;
  project_id?: string | null;
  team_id?: string | null;
};

type FolderState = {
  projects: Record<string, { project_path?: string } | undefined>;
  machineRoster: Parameters<typeof pathOnMyMachines>[0];
};

/** The folder a task pins (its own, else its project's), when it is on one of the viewer's machines: a teammate's
 *  task pins their own checkout. The server starts the session there whatever the composer shows (resolveTaskGitContext). */
export function taskPinnedFolder(st: FolderState, task: Pick<ComposeTask, "project_path" | "project_id">): string | undefined {
  const pinned = task.project_path || (task.project_id ? st.projects[task.project_id]?.project_path : undefined);
  return pinned && pathOnMyMachines(st.machineRoster, pinned) ? pinned : undefined;
}

/** A new-session stub's bound task as `short_id \u0001 title`, or "" when it is bound to none (components/ComposeTaskLine). */
export function useComposeTaskSig(conversationId: string): string {
  return useInboxStore((s) => {
    const row = s.sessions[conversationId] as { _linkedObject?: { type?: string }; active_task?: { short_id?: string; title?: string } } | undefined;
    const task = row?._linkedObject?.type === "task" ? row.active_task : undefined;
    return task?.short_id ? `${task.short_id}\u0001${task.title ?? ""}` : "";
  });
}

/** Open the composer for `task`, on `agentType` when given. A task that pins no folder opens in one the person maps to
 *  its team, where the server would route it (resolveTaskGitContext), else where a new session usually opens. */
export function openTaskCompose(task: ComposeTask, opts: { agentType?: string } = {}): void {
  const st = useInboxStore.getState();
  const folder = taskPinnedFolder(st, task)
    ?? (task.team_id ? workspaceStartFolderInStore(st, `team:${task.team_id}`)?.path : undefined);
  st.openCompose(draftForTask("", task.short_id), {
    ...(folder ? { projectPath: folder, gitRoot: folder } : {}),
    ...(opts.agentType ? { agentType: opts.agentType } : {}),
    linkedTask: { _id: String(task._id), short_id: task.short_id, title: task.title, status: task.status },
  });
}
