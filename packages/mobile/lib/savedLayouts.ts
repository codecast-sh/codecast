// Opening a layout saved on the desktop (web store/workbench.ts) on the phone:
// its workspace, its filter, its page views and its page, never its panes.
// Which layouts there are and where each opens is the web's own rule
// (web lib/workbenchList). No React Native here, so savedLayouts.test.ts
// opens layouts against the real store.
import { useInboxStore, type SavedViewRow } from '@codecast/web/store/inboxStore';
import { chipFilterOf, matchesWorkbenchFilter, pathOnly, type WorkbenchSnapshot } from '@codecast/web/store/workbench';
import { workbenchLanding, workbenchWorkspace } from '@codecast/web/lib/workbenchList';
import { switchWorkspace } from '@codecast/web/hooks/useSwitchWorkspace';
import { mobileRouteForUrl } from './linkRoutes';
import { PRIORITIES_PIN } from './tabPin';

const INBOX = '/(tabs)/inbox';

/** The phone's screen for the page a layout was saved on. A conversation is
 *  the moment's, not the layout's, so it opens the inbox, as does a page the
 *  phone has no screen for. */
export function layoutRoute(path: string | undefined, prioritiesPinned = false): string {
  const page = pathOnly(path ?? '');
  if (page.startsWith('/conversation/')) return INBOX;
  const route = mobileRouteForUrl(page) ?? INBOX;
  // The tab keeps the segment it was left on unless the address names one.
  if (route === '/(tabs)/tasks') return `${route}?segment=tasks`;
  return route === '/priorities' && prioritiesPinned ? '/(tabs)/pinned' : route;
}

/** Open a layout and return the screen to go to. `reachable` is false when its
 *  workspace is not the viewer's: it opens in the one they are in. */
export function openLayout(v: SavedViewRow): { route: string; reachable: boolean } {
  const start = useInboxStore.getState();
  const snap = v.prefs as WorkbenchSnapshot;
  const { workspace, reachable } = workbenchLanding(start, v);
  // The workspace first, so the filter applies to the lists it lands in.
  if (workspace !== (start.clientState.ui?.active_team_id ?? null)) void switchWorkspace(workspace);
  // The desktop's arrangement (panes, zen, sidebar pins) is synced, so the
  // phone hands back what is already there and writes none of it.
  const ui = start.clientState.ui;
  start.applyWorkbench({ ...snap, stage: undefined, slots: {}, zen: ui?.zen_mode ?? false, navSections: ui?.nav_sections }, v._id);
  return { route: layoutRoute(snap.path, ui?.mobile_tab_session === PRIORITIES_PIN), reachable };
}

type LayoutState = Pick<ReturnType<typeof useInboxStore.getState>, 'activeWorkbenchId' | 'clientState' | 'buckets'> & Parameters<typeof chipFilterOf>[0];

/** The layout last opened, while its workspace and filter are still the ones on screen. */
export function isLayoutOn(s: LayoutState, v: SavedViewRow): boolean {
  return s.activeWorkbenchId === v._id
    && workbenchWorkspace(v) === (s.clientState.ui?.active_team_id ?? null)
    && matchesWorkbenchFilter(v.prefs as WorkbenchSnapshot, { filter: chipFilterOf(s), buckets: s.buckets, inboxScope: s.clientState.ui?.inbox_scope });
}
