// Which saved layouts (store/workbench.ts) a viewer has, in what order, and the
// workspace each opens in: the rules the web's rail and the phone's menu share.
// Nothing here touches the desktop's panes (lib/workbenchSwitch does), so the
// phone can load it.
import { tActive } from "@codecast/shared/i18n";
import type { SavedViewRow } from "../store/clientPrefsTypes";
import type { WorkbenchSnapshot } from "../store/workbench";

/** The workspace a layout opens in: a team's id, or null for the viewer's own.
 *  One saved before layouts recorded it opens where it was made, its row's
 *  team, or personal without one. A teammate's shared layout always opens in
 *  the team it is shared with, wherever its owner last saved it. */
export function workbenchWorkspace(v: SavedViewRow): string | null {
  const saved = (v.prefs as WorkbenchSnapshot | undefined)?.workspace;
  return v.is_mine === false || saved === undefined ? v.team_id ?? null : saved;
}

export type WorkspaceState = {
  teams?: ReadonlyArray<{ _id?: string; name?: string }> | null;
  clientState: { ui?: { active_team_id?: string } };
};

/** Where opening a layout leaves the viewer: its workspace, or the one they are
 *  in when that team is gone or they are not in it (`reachable: false`). */
export function workbenchLanding(s: WorkspaceState, v: SavedViewRow): { workspace: string | null; reachable: boolean } {
  const want = workbenchWorkspace(v);
  const here = s.clientState.ui?.active_team_id ?? null;
  const reachable = want === null || want === here || (s.teams ?? []).some((t) => t._id === want);
  return { workspace: reachable ? want : here, reachable };
}

export function workspaceLabel(s: WorkspaceState, workspace: string | null): string {
  if (workspace === null) return tActive("Personal");
  return (s.teams ?? []).find((t) => t._id === workspace)?.name ?? tActive("another team");
}

/** The team sharing a layout puts it in front of: the one it is shared with,
 *  else the one it opens in, and for a personal one the team on screen. Null
 *  when there is none. */
export function workbenchShareTeam(s: WorkspaceState, v: SavedViewRow): string | null {
  return (v.shared ? v.team_id : workbenchWorkspace(v) ?? s.clientState.ui?.active_team_id) ?? null;
}

/** A layout's place in the viewer's order. The client key outlives the swap
 *  from the optimistic stub to the server row, so a layout dragged before its
 *  save comes back keeps its place. */
export function workbenchOrderKey(v: SavedViewRow): string {
  return v.client_key ?? v._id;
}

/** Every saved workbench this viewer can see, across all their teams, in their
 *  order: the order they dragged (ui.layout_order), then any layout not in it
 *  (a new one, or one a teammate just shared) by when it was made, so a new
 *  layout lands at the end. */
function orderedWorkbenches(
  savedViews: Record<string, SavedViewRow>,
  order: string[] | undefined,
): SavedViewRow[] {
  const place = new Map((order ?? []).map((k, i) => [k, i]));
  const rank = (v: SavedViewRow) => place.get(workbenchOrderKey(v)) ?? Infinity;
  return (Object.values(savedViews ?? {}) as SavedViewRow[])
    .filter((v) => v.page === "workspace")
    .sort((a, b) => rank(a) - rank(b) || (a.created_at ?? 0) - (b.created_at ?? 0));
}

/**
 * The saved workbenches, in rail order (see orderedWorkbenches): every one of
 * the viewer's own, whichever workspace it opens in, and the ones teammates
 * share with the active team, less those this viewer removed from their rail
 * (ui.hidden_layouts). ⌥1–⌥9 index into this same order, so the key you learn
 * from the rail's hint is the key that works.
 */
export function sortedWorkbenches(s: {
  savedViews: Record<string, SavedViewRow>;
  clientState: { ui?: { active_team_id?: string; layout_order?: string[]; hidden_layouts?: string[] } };
}): SavedViewRow[] {
  const teamId = s.clientState.ui?.active_team_id;
  const hidden = new Set(s.clientState.ui?.hidden_layouts ?? []);
  return orderedWorkbenches(s.savedViews, s.clientState.ui?.layout_order)
    .filter((v) => (v.is_mine !== false || !v.team_id || v.team_id === teamId) && !hidden.has(v._id));
}

/** The viewer's order after dropping one layout just before or after another.
 *  Built over every workbench they can see, so moving one in this team's rail
 *  keeps another team's layouts where they were, and a deleted layout drops
 *  out of the stored order. Null when the drop changes nothing. */
export function reorderedWorkbenchKeys(
  savedViews: Record<string, SavedViewRow>,
  order: string[] | undefined,
  draggedId: string,
  targetId: string,
  after: boolean,
): string[] | null {
  const keys = orderedWorkbenches(savedViews, order).map(workbenchOrderKey);
  const dragged = savedViews[draggedId];
  const target = savedViews[targetId];
  if (!dragged || !target || draggedId === targetId) return null;
  const rest = keys.filter((k) => k !== workbenchOrderKey(dragged));
  const at = rest.indexOf(workbenchOrderKey(target)) + (after ? 1 : 0);
  const next = [...rest.slice(0, at), workbenchOrderKey(dragged), ...rest.slice(at)];
  return next.every((k, i) => k === keys[i]) ? null : next;
}
