import { useInboxStore, type SavedViewRow } from "../store/inboxStore";
import { surfaceForPath, type SurfaceKind } from "../store/workspace";
import type { WorkbenchSnapshot } from "../store/workbench";
import { countLeaves, leavesOf } from "../store/stageSplit";
import { isInboxRoute } from "./inboxRouting";
import { stageRepointLeaves } from "./stage";

// The inbox canonicalizes its URL to /conversation/<id> while a session is
// open; both are the same surface, and hopping between them would close the
// conversation you are reading.
function sameSurface(a: SurfaceKind, b: SurfaceKind): boolean {
  if (a === b) return true;
  const conv = (s: SurfaceKind) => s === "inbox" || s === "conversation";
  return conv(a) && conv(b);
}

/**
 * The saved workbenches, in rail order: yours first, then teammates' shared
 * ones, alphabetical within each. ⌥1–⌥4 index into this same order, so the
 * key you learn from the rail's hint is the key that works.
 */
export function sortedWorkbenches(s: {
  savedViews: Record<string, SavedViewRow>;
  clientState: { ui?: { active_team_id?: string } };
}): SavedViewRow[] {
  const teamId = s.clientState.ui?.active_team_id;
  return (Object.values(s.savedViews ?? {}) as SavedViewRow[])
    .filter((v) => v.page === "workspace" && (!v.team_id || v.team_id === teamId))
    .sort((a, b) => Number(!!b.is_mine) - Number(!!a.is_mine) || (a.name || "").localeCompare(b.name || ""));
}

/**
 * Switch to a workbench: restore the chrome atomically (store action), and go
 * to the arrangement's surface — unless you are already on it, in which case
 * the page (and whatever conversation or detail it shows) stays put.
 */
export function switchToWorkbench(
  snap: WorkbenchSnapshot,
  nav: { push: (path: string) => void },
  pathname?: string | null,
  id?: string,
) {
  const st = useInboxStore.getState();
  // A stage split into panes is an arrangement of its own (a pinned Priorities
  // beside the inbox): the layout restores its views into every pane and moves
  // none of them. Each pane on a view page reopens at its bare address, since
  // a pane reads its view from its own address while that names one.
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
      if (views && ADDRESS_VIEW_PAGES.has(page)) return page;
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
  if (goes) nav.push(snap.path!);
  // These lists read their view from the address while it names one, so
  // staying on one would keep the old view over the one the layout just
  // restored. The bare address reopens the restored view.
  else if ((snap.views || snap.priorities) && pathname && ADDRESS_VIEW_PAGES.has(pathname)) nav.push(pathname);
}

/** usePriorityFiltersState on /priorities, useTaskUrlState on /tasks, useDecisionView on /decisions,
 *  useActivityView on its two tabs, useRememberedFilters on /deploys and /prompts. */
const ADDRESS_VIEW_PAGES = new Set(["/priorities", "/tasks", "/decisions", "/team/activity", "/feed", "/deploys", "/prompts"]);
const pathOnly = (path: string) => path.split(/[?#]/)[0];
