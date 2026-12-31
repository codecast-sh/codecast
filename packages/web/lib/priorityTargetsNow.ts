// "Move to priority" for a session or a task, as the right-click menus and the
// command menu both offer it: the viewer's open priorities read once from the
// store when the menu opens, and the writes a pick makes.
import { toast } from "sonner";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";
import { useInboxStore } from "../store/inboxStore";
import { workspaceRows } from "../hooks/useWorkspaceCollection";
import { priorityMoveTargets, type PriorityTargetGroup } from "./priorityMoveTargets";
import { priorityWrites } from "./priorityWrites";
import { activeWorkspaceKey, workspaceRefOf, type WorkspaceKey } from "./workspaceScope";

export const PRIORITY_WRITES = priorityWrites((message) => toast.error(message));

/** The viewer's open priorities a session or task can move to: in every workspace they hold, or only `workspace`, the active one first. One-shot, like the labels. */
export function priorityTargetsNow(workspace?: string): { groups: PriorityTargetGroup[]; rows: PriorityRow[] } {
  const s = useInboxStore.getState();
  const viewer = s.currentUser?._id ? String(s.currentUser._id) : null;
  const keys = workspace ? [workspace] : [...((s.teams ?? []) as Array<{ _id: string }>).map((t) => `team:${t._id}`), ...(viewer ? [`user:${viewer}`] : [])];
  const rows = keys.flatMap((k) => workspaceRows<PriorityRow>("priorities", (s.priorities ?? {}) as Record<string, PriorityRow>, k as WorkspaceKey));
  return { rows, groups: priorityMoveTargets(rows, activeWorkspaceKey(s.clientState.ui?.active_team_id, viewer), workspace) };
}

export function workspaceLabel(workspace: string): string {
  const ref = workspaceRefOf({ workspace });
  if (ref?.kind !== "team") return "Personal";
  return ((useInboxStore.getState().teams ?? []) as Array<{ _id?: string; name?: string }>).find((t) => t?._id === ref.id)?.name ?? "Team";
}

/** The viewer's own priority a session is on, open or not. */
export function sessionPriorityOf(session: { priority_id?: unknown }, rows: readonly PriorityRow[]): PriorityRow | null {
  return session.priority_id ? rows.find((r) => String(r._id) === String(session.priority_id) && r.mine) ?? null : null;
}

export function moveSessionToPriority(sessionId: string, from: PriorityRow | null, to: string, title: string): void {
  PRIORITY_WRITES.moveSession(sessionId, from?.short_id ?? "", to);
  toast.success(`Moved to ${title}`);
}

export function takeSessionOffPriority(sessionId: string, from: PriorityRow): void {
  PRIORITY_WRITES.sessionNotThis(sessionId, from.short_id);
  toast.success(`Took it off ${from.title}`);
}
