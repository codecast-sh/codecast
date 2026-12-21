// The inbox's groupings other than Status, read the way the desktop panel
// (GlobalSessionPanel) reads them: the lens groups (lib/inboxLensGroups), the
// Browser list, the Favorites shelf, and what the Group by and Sort by menus
// offer under the desktop's availability rules.
import { useCallback, useMemo } from 'react';
import { useQuery } from 'convex/react';
import { api } from '@codecast/convex/convex/_generated/api';
import {
  useInboxStore, type InboxSession, type BucketItem, selectFavoriteSessions, sortLabels, computeChipCounts,
  orgLensSourcesOf, orgLensWakeSig, orgLensAvailable, ORG_LENS_MODES,
} from '@codecast/web/store/inboxStore';
import { inboxArrangeOptions, type InboxArrange } from '@codecast/web/store/inboxArrange';
import type { InboxViewMode } from '@codecast/web/store/clientPrefsTypes';
import { machineChipKey, machineIdOfChipKey } from '@codecast/web/store/workProjects';
import { browserTabsByConversation, groupSessionsByBrowser, type BrowserTabRow } from '@codecast/web/store/browserTabsView';
import { useSyncBrowserTabs } from '@codecast/web/hooks/useSyncBrowserTabs';
import { useSyncInitiatives } from '@codecast/web/hooks/useInitiatives';
import { useConvexSync } from '@codecast/web/hooks/useConvexSync';
import { useAxisKeyName, useRosterMachines } from '@/components/inbox/InboxControls';
import { useWorkspaceFeatureState } from '@/lib/teamFeatures';
import { lensGroups, type LensGroup, type LensGroupInputs as LensInput } from '@/lib/inboxLensGroups';
import type { useInboxPlacement } from '@/hooks/useInboxPlacement';

type Placed = ReturnType<typeof useInboxPlacement>['placed'];

export function useInboxLenses(o: {
  showFavorites: boolean;
  viewMode: InboxViewMode;
  arrange: Pick<InboxArrange, 'sort' | 'oldestFirst'>;
  noProject: LensInput['noProject'];
  sortPlaceOf: LensInput['placeOf'];
  arranged: (rows: InboxSession[]) => InboxSession[];
  chipMatches: (s: InboxSession) => boolean;
  sessionsSig: unknown;
  coarseNow: number;
  buckets: Record<string, BucketItem>;
  bucketByConv: Record<string, string | undefined>;
  planRows: unknown;
  placed: Placed;
  triggerRows: NonNullable<LensInput['triggerRows']>;
  activeSessions: InboxSession[];
  /** The lens pool's parts, in the desktop's order: pinned (each leads its
   *  own group), new, asking, needs input, done, dormant, working. */
  lensRows: InboxSession[][];
  hidden: InboxSession[][];
}) {
  const { showFavorites, viewMode, arrange, noProject, sortPlaceOf, arranged, chipMatches, sessionsSig, coarseNow, buckets, bucketByConv, planRows, placed, triggerRows, activeSessions } = o;
  // The org lenses' sources (goals fed here; tasks, plans, projects and the
  // org tree are fed app-wide), the named machines, the browser tabs.
  useSyncInitiatives();
  useSyncBrowserTabs();
  const lensSig = useInboxStore(orgLensWakeSig as never) as string;
  const lensSources = useMemo(
    () => orgLensSourcesOf(useInboxStore.getState() as never),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- lensSig and sessionsSig are the wake
    [lensSig, sessionsSig],
  );
  const machines = useRosterMachines();
  const axisName = useAxisKeyName();
  const browserTabsRows = useInboxStore((s) => s.browserTabs) as Record<string, BrowserTabRow> | undefined;
  const browserTabsByConv = useMemo(() => browserTabsByConversation(browserTabsRows, coarseNow), [browserTabsRows, coarseNow]);

  // eslint-disable-next-line react-hooks/exhaustive-deps -- the parts are the wake
  const lensRows = useMemo(() => o.lensRows.flat(), o.lensRows);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the parts are the wake
  const hidden = useMemo(() => o.hidden.flat(), o.hidden);
  const lensView = useMemo((): LensGroup[] | null => {
    if (showFavorites) return null;
    return lensGroups({
      mode: viewMode,
      rows: lensRows,
      arrange,
      placeOf: sortPlaceOf,
      buckets,
      bucketByConv,
      plan: { plans: (planRows ?? undefined) as never, placements: placed.placements, sessions: useInboxStore.getState().sessions, now: coarseNow },
      org: lensSources,
      noProject,
      namedMachine: (deviceId) => machines.has(deviceId),
      machineName: (deviceId) => axisName(machineChipKey(deviceId)),
      triggerRows,
      hidden,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- axisName reads the roster machines already in deps; arrange by its fields
  }, [showFavorites, viewMode, lensRows, arrange.sort, arrange.oldestFirst, noProject, sortPlaceOf, buckets, bucketByConv, planRows, placed, coarseNow, lensSources, machines, triggerRows, hidden]);

  // Browser: every cached session with a tab open, most recently driven
  // first (or in the chosen sort), whatever its state, the filter narrowing it.
  const browserView = useMemo(
    () => (viewMode === 'browser' && !showFavorites
      ? arranged(groupSessionsByBrowser(Object.values(useInboxStore.getState().sessions).filter(chipMatches), browserTabsByConv))
      : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sessionsSig gates the sessions map
    [viewMode, showFavorites, arranged, chipMatches, browserTabsByConv, sessionsSig],
  );

  // Favorites (the ⋯ menu): the kept sessions, whatever their age or state.
  // The kept list is fed while the shelf is up (the desktop's Sidebar feeds it).
  const favoritesList = useQuery(api.conversations.listFavorites, showFavorites ? {} : 'skip');
  useConvexSync(favoritesList, useCallback((list: unknown) => useInboxStore.getState().syncTable('favorites', list as never), []));
  const favoritesSig = useInboxStore((s) => (showFavorites ? ((s.favorites ?? []) as Array<{ _id?: string }>).map((f) => f?._id).join(',') : ''));
  const allFavorites = useMemo(
    () => (showFavorites ? selectFavoriteSessions(useInboxStore.getState().sessions as never, undefined, useInboxStore.getState().favorites as never) as InboxSession[] : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- favoritesSig and sessionsSig are the wake
    [showFavorites, favoritesSig, sessionsSig],
  );

  // What Group by and Sort by offer, from the desktop's availability inputs
  // (GlobalSessionPanel's inboxViewModes call).
  const prioritiesOn = useWorkspaceFeatureState('priorities') === true;
  const arrangeOptions = useMemo(() => {
    const named = computeChipCounts(activeSessions, bucketByConv).machineCounts.filter(([k]) => machines.has(machineIdOfChipKey(k)!));
    return inboxArrangeOptions({
      hasPriorities: prioritiesOn,
      hasLabels: sortLabels(buckets).length > 0,
      hasPlans: activeSessions.some((x) => !!x.active_plan),
      orgLenses: ORG_LENS_MODES.filter((m) => orgLensAvailable(m, activeSessions, lensSources)),
      hasTriggers: triggerRows.length > 0,
      hasMachines: named.length > 1,
      hasBrowser: browserTabsByConv.size > 0 || viewMode === 'browser',
    });
  }, [prioritiesOn, buckets, activeSessions, bucketByConv, machines, lensSources, triggerRows, browserTabsByConv, viewMode]);

  return { lensView, browserView, allFavorites, arrangeOptions };
}
