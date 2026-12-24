// A machine stop's owner (flows.md, `machine_owner=`): a stop the flow's own machinery caused goes to the role that
// fixes that machinery as a task, never to a person's decision card. One open task per flow and stop: a later run
// that stops the same way comments on it instead of filing another. The run's problem is blocked on it.

type Call = (route: string, body: Record<string, any>) => Promise<any | null>;

export type MachineStop = {
  owner: string;
  flow: string;
  flowLabel?: string;
  stopId: string;
  stopLabel: string;
  why: string;
  /** The problem the run stopped on; a run of none files the stop alone. */
  taskId?: string;
  projectPath?: string;
  /** The access key of the task or run that stopped (`team:<id>`, `user:<id>`): the stop is filed where it can be read, never by its routing team. The folder alone names no team on a machine whose account never mapped it. */
  workspace?: string | null;
  runUrl?: string;
};

/** The label that names one flow's one stop, which a later run finds the open task by. */
export const machineStopLabel = (flow: string, stopId: string): string => `machine-stop:${flow}:${stopId}`;

/** Files (or comments on) the owner's task for this stop and blocks the problem on it; the task's id, or null when nothing was written (the lookup or the filing got no answer). */
export async function fileMachineStop(call: Call, stop: MachineStop): Promise<string | null> {
  const label = machineStopLabel(stop.flow, stop.stopId);
  const teamId = /^team:(.+)$/.exec(stop.workspace ?? "")?.[1];
  const where = { ...(stop.projectPath ? { project_path: stop.projectPath } : {}), ...(teamId ? { workspace: "team", team_id: teamId } : stop.workspace ? { workspace: "personal" } : {}) };
  const said = `${stop.why}\n\n${stop.taskId ? `Stopped ${stop.taskId}.` : "The run is bound to no task."}${stop.runUrl ? ` Run: ${stop.runUrl}` : ""}`;
  const found = await call("/cli/work/list", { label, ...where });
  const rows: any[] | undefined = Array.isArray(found) ? found : found?.tasks;
  // With no answer to the lookup, an open task for this stop may exist unseen: write nothing rather than file a duplicate.
  if (!Array.isArray(rows)) return null;
  // The server matches labels without case, so this does too: a flow named with capitals still finds its open task.
  const named = (t: any) => (t.labels ?? []).some((l: string) => l.toLowerCase() === label.toLowerCase());
  let owned: string | undefined = rows.find((t) => named(t) && t.status !== "done" && t.status !== "dropped")?.short_id;
  if (owned) {
    await call("/cli/work/comment", { short_id: owned, comment_type: "note", text: said });
  } else {
    const made = await call("/cli/work/create", {
      title: `${stop.flowLabel || stop.flow}: ${stop.stopLabel}`,
      description: `Runs of the ${stop.flowLabel || stop.flow} flow stop at "${stop.stopLabel}", which its own machinery causes, not the change it carries. Each stopped problem is blocked on this task until it is fixed.\n\n${said}`,
      task_type: "bug",
      assignee: stop.owner,
      labels: [label],
      ...where,
    });
    owned = made?.short_id;
  }
  if (!owned) return null;
  if (stop.taskId) await call("/cli/work/dep", { short_id: stop.taskId, blocked_by: owned });
  return owned;
}
