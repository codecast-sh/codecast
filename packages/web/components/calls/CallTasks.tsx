"use client";

// The tasks pulled from a call (tasks.from_call), under the recap on the call
// page. The list derives from the store's task rows, so a task linked here, on
// another device or by `cast task create --from-call` shows at once. Linking
// an existing task is the palette in pick mode; typing a new title there
// creates one on the call.

import { useMemo, type MouseEvent } from "react";
import { useRouter } from "next/navigation";
import { ListPlus, Plus, X } from "lucide-react";
import { taskVisual } from "../TaskStatusBadge";
import { openBeside } from "../../lib/stage";
import { taskFacePath } from "../../lib/workUnit";
import { createTaskAndAdopt } from "../../lib/taskActions";
import { useWorkspaceCollection } from "../../hooks/useWorkspaceCollection";
import { useSyncCallTasks } from "../../hooks/useSyncTasks";
import { useInboxStore } from "../../store/inboxStore";
import type { WorkspaceKey } from "../../lib/workspaceScope";
import { callIsPrivate, type CallPrivacyRow } from "../../lib/calls/personalCalls";

type CallRef = CallPrivacyRow & { _id: string; team_id?: string };
type CallTask = { _id: string; short_id: string; title: string; status: string; from_call?: string; created_at?: number };

const callTaskSig = (row: any) => `${row.from_call ?? ""}|${row.status}|${row.title}|${row.short_id}`;

/** Where a call's tasks live: a private call's in the viewer's Personal
 *  workspace (its team would show them to people the call is closed to),
 *  any other call's in the team it routes to. */
export function callTaskWorkspace(call: CallRef, viewerId: string): WorkspaceKey | null {
  if (viewerId && callIsPrivate(call, viewerId)) return `user:${viewerId}`;
  return call.team_id ? `team:${call.team_id}` : null;
}

/** The live tasks pulled from this call, oldest first, fed by the call and
 *  read in both places they are filed (its team, and the viewer's Personal
 *  for a private call), so the page shows them whichever workspace is active
 *  and a recording's tasks stay when it is later shared. */
export function useCallTasks(call: CallRef | null | undefined): CallTask[] {
  const viewerId = useInboxStore((s) => (s.currentUser?._id ? String(s.currentUser._id) : ""));
  useSyncCallTasks(call?._id);
  const teamRows = useWorkspaceCollection<CallTask>("tasks", callTaskSig, call?.team_id ? `team:${call.team_id}` : null);
  const myRows = useWorkspaceCollection<CallTask>("tasks", callTaskSig, viewerId ? `user:${viewerId}` : null);
  return useMemo(() => {
    const seen = new Set<string>();
    return [...teamRows, ...myRows]
      .filter((t) => !!call && t.from_call === call._id && t.status !== "dropped" && !seen.has(t._id) && !!seen.add(t._id))
      .sort((a, b) => (a.created_at ?? 0) - (b.created_at ?? 0));
  }, [teamRows, myRows, call?._id]);
}

/** A new task on this call, filed where its tasks live (callTaskWorkspace). */
export function makeCallTask(call: CallRef, title: string) {
  const t = title.trim();
  if (!t) return;
  const viewerId = String(useInboxStore.getState().currentUser?._id ?? "");
  const workspace = callTaskWorkspace(call, viewerId);
  void createTaskAndAdopt({
    title: t,
    from_call: call._id,
    ...(workspace?.startsWith("user:") ? { workspace: "personal" } : call.team_id ? { team_id: call.team_id, workspace: "team" } : {}),
  });
}

/** Pick a task to link to this call, or type a title to create one. */
function pickCallTask(call: CallRef) {
  useInboxStore.getState().openPalette({
    pick: {
      title: "Add a task to this call",
      kinds: ["task"],
      extras: [{ key: "new", label: "New task with the title typed above", icon: "sparkles", primary: true, needsQuery: true }],
      onPick: (target, result) => {
        if (target.kind === "extra") return makeCallTask(call, result.query);
        const s = useInboxStore.getState();
        const row = (s.tasks as any)[target.id];
        if (row?.short_id) s.updateTask(row.short_id, { from_call: call._id });
      },
    },
  });
}

/** Opens a task beside the page (or on its own page where nothing opens beside). */
export function useOpenTask() {
  const router = useRouter();
  return (e: MouseEvent, t: { _id: string; short_id?: string | null }) => {
    e.preventDefault();
    const path = taskFacePath(t);
    if (!openBeside(path)) router.push(path);
  };
}

function CallTaskRow({ task: t }: { task: CallTask }) {
  const openTask = useOpenTask();
  const open = (e: MouseEvent) => openTask(e, t);
  const { icon: StatusIcon, color, label } = taskVisual(t.status);
  return (
    <li className="group rt-task">
      <a href={taskFacePath(t)} onClick={open} className="rt-task-link" title={`${t.short_id}: ${t.title} (${label.toLowerCase()})`}>
        <StatusIcon className={`h-3.5 w-3.5 flex-shrink-0 ${color}`} />
        <span className="rt-task-id">{t.short_id}</span>
        <span className="truncate">{t.title}</span>
      </a>
      <button
        type="button"
        className="rt-task-unlink"
        onClick={() => useInboxStore.getState().updateTask(t.short_id, { from_call: "" })}
        title="Unlink from this call (the task stays)"
        aria-label={`Unlink ${t.short_id} from this call`}
      >
        <X className="h-3 w-3" />
      </button>
    </li>
  );
}

export function CallTasks({ call, tasks }: { call: CallRef; tasks: CallTask[] }) {
  return (
    <section className="rt-tasks" aria-label="Tasks from this call">
      <div className="rt-tasks-head">
        <span className="rt-recap-items-label">
          <ListPlus className="h-3 w-3" /> Tasks{tasks.length > 0 ? ` · ${tasks.length}` : ""}
        </span>
        <button type="button" className="rt-tasks-add" onClick={() => pickCallTask(call)} title="Link a task to this call, or create one">
          <Plus className="h-3 w-3" /> Add task
        </button>
      </div>
      {tasks.length === 0 ? (
        <p className="rt-tasks-empty">None yet. Make one from an action item, or add one.</p>
      ) : (
        <ul>
          {tasks.map((t) => <CallTaskRow key={t._id} task={t} />)}
        </ul>
      )}
    </section>
  );
}
