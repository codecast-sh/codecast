import { toast } from "sonner";
import { tActive } from "@codecast/shared/i18n";
import { switchWorkspace } from "../hooks/useSwitchWorkspace";
import { useInboxStore, type SavedViewRow } from "../store/inboxStore";
import { surfaceForPath, type SurfaceKind } from "../store/workspace";
import { ADDRESS_VIEW_PAGES, pathOnly, captureStage, snapshotViews, type WorkbenchSnapshot } from "../store/workbench";
import { countLeaves, leavesOf } from "../store/stageSplit";
import { decisionView, isDecisionsPath, viewFields, withView } from "./decisions/decisionRows";
import { isInboxRoute } from "./inboxRouting";
import { stageRepointLeaves, stageRestore } from "./stage";

// The inbox canonicalizes its URL to /conversation/<id> while a session is
// open; both are the same surface, and hopping between them would close the
// conversation you are reading.
function sameSurface(a: SurfaceKind, b: SurfaceKind): boolean {
  if (a === b) return true;
  const conv = (s: SurfaceKind) => s === "inbox" || s === "conversation";
  return conv(a) && conv(b);
}

/** Where a layout's view page reopens: its bare address, which shows the view
 *  the layout restored. The Decisions page opens on Mine at its bare address,
 *  so the view a layout holds goes in the address. */
function restoredViewPath(page: string, snap: WorkbenchSnapshot): string {
  if (!isDecisionsPath(pathOnly(page))) return page;
  return withView(page, viewFields(decisionView((snapshotViews(snap).decision_view ?? {}) as Parameters<typeof decisionView>[0])));
}

/** The address a page on screen takes when a layout restores its views, or
 *  null for one that keeps its own. A decision open beside the list stays
 *  open, with the set it is walked in, and only the list's view changes. */
function reopenedAddress(address: string, snap: WorkbenchSnapshot): string | null {
  const page = pathOnly(address);
  // A layout saved without a Decisions view leaves the one on screen.
  if (isDecisionsPath(page) && !("decision_view" in snapshotViews(snap))) return null;
  if (ADDRESS_VIEW_PAGES.has(page)) return restoredViewPath(page, snap);
  return isDecisionsPath(page) ? restoredViewPath(address.split("#")[0], snap) : null;
}

/** The workspace a layout opens in: a team's id, or null for the viewer's own.
 *  One saved before layouts recorded it opens where it was made, its row's
 *  team, or personal without one. A teammate's shared layout always opens in
 *  the team it is shared with, wherever its owner last saved it. */
export function workbenchWorkspace(v: SavedViewRow): string | null {
  const saved = (v.prefs as WorkbenchSnapshot | undefined)?.workspace;
  return v.is_mine === false || saved === undefined ? v.team_id ?? null : saved;
}

type WorkspaceState = {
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

/** Where a layout saved or updated now opens: the workspace on screen. */
const opensHere = (s: WorkspaceState) => ({
  description: tActive("Opens in {workspace}", { workspace: workspaceLabel(s, s.clientState.ui?.active_team_id ?? null) }),
});

/** Save the current arrangement as a layout, and say where it opens. */
export function saveCurrentWorkbench(name: string, path?: string) {
  const s = useInboxStore.getState();
  s.saveWorkbench(name, path);
  toast.success(tActive("Saved the layout \"{name}\"", { name }), opensHere(s));
}

/** Overwrite a layout with the current arrangement, and say where it now opens. */
export function updateCurrentWorkbench(v: { _id: string; name: string }, path?: string) {
  const s = useInboxStore.getState();
  s.updateWorkbench(v._id, path);
  toast.success(tActive("\"{name}\" now matches the current layout", { name: v.name }), opensHere(s));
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

/**
 * Switch to a workbench: go to its workspace, restore the chrome atomically
 * (store action), and go to the arrangement's surface — unless you are already
 * on it, in which case the page (and whatever conversation or detail it shows)
 * stays put.
 */
export function switchToWorkbench(
  snap: WorkbenchSnapshot,
  nav: { push: (path: string) => void },
  pathname?: string | null,
  id?: string,
) {
  // The workspace first, so the filter is applied and focus evicted against
  // the lists of the workspace it lands in.
  const start = useInboxStore.getState();
  const saved = id ? start.savedViews[id] : undefined;
  if (saved) {
    const landing = workbenchLanding(start, saved);
    if (!landing.reachable) {
      toast.error(tActive("\"{name}\" opened in this workspace", { name: saved.name }), {
        description: tActive("You don't have access to the workspace it was saved in."),
      });
    } else if (landing.workspace !== (start.clientState.ui?.active_team_id ?? null)) {
      void switchWorkspace(landing.workspace);
    }
  }
  // A layout that recorded its panes lays them out first (each pane's page,
  // place, width and pin), so what follows works on the stage it restores.
  if (snap.stage !== undefined) {
    stageRestore(snap.stage);
    const s = useInboxStore.getState();
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    if (tab) pathname = pathOnly(tab.path);
  } else if (id) {
    // A layout saved before layouts recorded panes leaves them as they are, so
    // the split on screen is the one it has been showing: it takes that split
    // as its own, and the next switch brings it back after a pane was closed
    // or expanded.
    const s = useInboxStore.getState();
    const row = s.savedViews[id];
    const stage = captureStage(s.tabs.find((t) => t.id === s.activeTabId)?.layout);
    if (row?.is_mine && stage) s.updateSavedView(id, { prefs: { ...row.prefs, stage } });
  }
  const st = useInboxStore.getState();
  // On a split stage (a pinned Priorities beside the inbox) the layout
  // restores its views into every pane and navigates none of them. Each pane
  // on a view page reopens at its restored address (reopenedAddress), since a
  // pane reads its view from its own address while that names one.
  const layout = st.tabs.find((t) => t.id === st.activeTabId)?.layout;
  if (countLeaves(layout) > 1) {
    // The filter evicts against the inbox pane whichever pane has focus, so a
    // focused Priorities never leaves the inbox on a session the layout hides.
    const inboxPane = leavesOf(layout).find((l) => isInboxRoute(pathOnly(l.path)));
    const before = st.currentSessionId;
    st.applyWorkbench(snap, id, inboxPane ? pathOnly(inboxPane.path) : pathname);
    // An unfocused inbox pane keeps its own ?s=, which it re-asserts when it
    // takes focus, so it follows a selection the filter moved.
    const after = useInboxStore.getState().currentSessionId;
    const views = !!(snap.views || snap.priorities);
    stageRepointLeaves((p) => {
      const page = pathOnly(p);
      const reopened = views ? reopenedAddress(p, snap) : null;
      if (reopened) return reopened;
      if (after !== before && page === "/inbox") return after ? `/inbox?s=${after}` : "/inbox";
      return null;
    });
    return;
  }
  // Where we LAND is resolved first: the arrangement's filter is applied against
  // the destination's session list, so a layout that changes surface must evict
  // focus using the surface you are arriving on, not the one you are leaving.
  const goes = !!snap.path && !sameSurface(surfaceForPath(snap.path), surfaceForPath(pathname ?? ""));
  useInboxStore.getState().applyWorkbench(snap, id, goes ? snap.path! : pathname);
  if (goes) {
    nav.push(restoredViewPath(snap.path!, snap));
    return;
  }
  // These lists read their view from the address while it names one, so
  // staying on one would keep the old view over the one the layout just
  // restored. The caller knows only the path; the active tab holds the rest of
  // the address.
  if (!pathname || !(snap.views || snap.priorities)) return;
  const tabPath = st.tabs.find((t) => t.id === st.activeTabId)?.path;
  const reopened = reopenedAddress(tabPath && pathOnly(tabPath) === pathname ? tabPath : pathname, snap);
  if (reopened) nav.push(reopened);
}
