// The phone Priorities list's data (app/priorities.tsx): priorities.list over
// every workspace the viewer holds, live while the screen is open (web's
// hooks/usePriorityFeeds, which the inbox's polled feeder shares), read across
<<<<<<< ours
// every workspace, each rank read live from its place (read again when a
// sleeping one's snooze passes, so it is back in its place within half a
// minute with no relaunch); the active workspace's pass
// timing from its own small query (priorities.timing); and the viewer's view
// of the list (Group by, Compact, folded headings, Show done and polish
// milestones, and the filters, sort and hidden workspaces) from clientState.ui.priorities_view, so it follows them to every
||||||| base
// every workspace, each rank read live from its place; the active workspace's pass
// timing from its own small query (priorities.timing); and the viewer's view
// of the list (Group by, Compact, folded headings, Show done and polish
// milestones, and the filters, sort and hidden workspaces) from clientState.ui.priorities_view, so it follows them to every
=======
// every workspace, each rank read live from its place and each task item from
// the store's task rows (web lib/priorityLive withLiveTasks, as web's
// hooks/usePriorities lays them); the active workspace's pass timing from its
// own small query (priorities.timing); and the viewer's view of the list
// (Group by, Compact, folded headings, and the filters, sort and hidden
// workspaces) from clientState.ui.priorities_view, so it follows them to every
>>>>>>> theirs
// device. The phone has no address: the pref is the filters' truth, and the
// search text alone is the screen's own, never remembered. Web's
// hooks/usePriorities is the twin, with the same args, prefs key and
// usePriorityFilters, but imports sonner, which the phone lacks.
import { createContext, useCallback, useContext, useDeferredValue, useMemo, useRef, useState } from 'react';
import { api as _api } from '@codecast/convex/convex/_generated/api';
import type { PriorityRow } from '@codecast/shared/contracts/priorities';
import type { useSyncCollection } from '@codecast/web/hooks/useSyncCollection';
import { useSyncPriorities } from '@codecast/web/hooks/usePriorityFeeds';
import { useQueryNoThrow } from '@codecast/web/hooks/useQueryNoThrow';
import { useNowWhen } from '@codecast/web/hooks/useCoarseNow';
import { useActiveWorkspaceKey, useWorkspacesCollection } from '@codecast/web/hooks/useWorkspaceCollection';
import { listMeta, prioritySig, withLiveRanks, type PriorityListMeta } from '@codecast/web/lib/priorities';
import { liveTasksSig, withLiveTasks } from '@codecast/web/lib/priorityLive';
import { DEFAULT_GROUP_BY, type GroupBy } from '@codecast/web/lib/prioritySections';
import { DEFAULT_FILTERS, DEFAULT_SORT, isSleeping, type PriorityFilters, type PrioritySort } from '@codecast/web/lib/priorityFilters';
import { useInboxStore } from '@codecast/web/store/inboxStore';
import { prefAfter, viewOfPref, type PriorityFiltersPatch } from '@/lib/prioritiesList';

const api = _api as any;

/** Every workspace the viewer holds: each of their teams, and their own. */
function useHeldWorkspaceKeys(): string[] {
  const teams = useInboxStore((s) => (s.teams ?? []).map((t: any) => `team:${t._id}`).join('\n'));
  const personal = useInboxStore((s) => (s.currentUser?._id ? `user:${s.currentUser._id}` : ''));
  return useMemo(() => [...(teams ? teams.split('\n') : []), ...(personal ? [personal] : [])], [teams, personal]);
}

export function usePriorityList(): { feed: ReturnType<typeof useSyncCollection>; rows: PriorityRow[]; meta: PriorityListMeta } {
  const workspace = useActiveWorkspaceKey();
  const feed = useSyncPriorities();
  const stored = useWorkspacesCollection<PriorityRow>('priorities', prioritySig, useHeldWorkspaceKeys());
<<<<<<< ours
  // Which rows sleep at a time: the clock re-renders only when one wakes, and every reader of the rows reclassifies then (web hooks/usePriorities).
  const now = useNowWhen((t) => stored.filter((r) => isSleeping(r, t)).map((r) => r.short_id).join(','), 30_000);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `now` moves only when a row wakes
  const rows = useMemo(() => withLiveRanks(stored), [stored, now]);
||||||| base
  const rows = useMemo(() => withLiveRanks(stored), [stored]);
=======
  // The store's task rows laid over each row's items: a task closed here paints its critical count and done state at once.
  const tasks = useInboxStore((s) => liveTasksSig(stored, s.tasks));
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `tasks` is the digest of what withLiveTasks reads
  const rows = useMemo(() => withLiveRanks(stored.map((r) => withLiveTasks(r, useInboxStore.getState().tasks))), [stored, tasks]);
>>>>>>> theirs
  // When the active workspace's pass runs: its own query, so a workspace switch never re-runs the list.
  const meta = listMeta(useQueryNoThrow(api.priorities.timing, workspace ? { workspace } : 'skip', { remember: true }).data as PriorityListMeta | null | undefined);
  return { feed, rows, meta };
}

/** The viewer's view of the list: the grouping as stored, Compact and folded headings (web lib/priorityGlance). The workspaces turned off, the filters and the sort are usePriorityFilters'. */
export type PrioritiesViewPrefs = { groupBy: unknown; compact: boolean; collapsed: string[] };
export type PrioritiesViewPatch = Partial<{ group_by: GroupBy; compact: boolean; collapsed: string[] }>;

const NO_COLLAPSED: string[] = [];

/** The viewer's view and its setter, from the ui prefs bag (one stamped key, written whole), the key web's /priorities reads. */
export function usePrioritiesView(): [PrioritiesViewPrefs, (patch: PrioritiesViewPatch) => void] {
  const stored = useInboxStore((s) => s.clientState.ui?.priorities_view);
  const updateClientUI = useInboxStore((s) => s.updateClientUI);
  const groupBy = stored?.group_by ?? DEFAULT_GROUP_BY;
  const compact = !!stored?.compact;
  const collapsed = stored?.collapsed ?? NO_COLLAPSED;
  const view = useMemo(() => ({ groupBy, compact, collapsed }), [groupBy, compact, collapsed]);
  const set = useCallback((patch: PrioritiesViewPatch) => {
    const current = useInboxStore.getState().clientState.ui?.priorities_view;
    updateClientUI({ priorities_view: { ...current, ...patch } });
  }, [updateClientUI]);
  return [view, set];
}

/** The filters as the list draws them (web lib/priorityFilters), with what the toolbar needs beside them. */
export type PriorityFiltersState = {
  /** `q` follows the search field a beat behind (useDeferredValue), so a key never waits on the list. */
  filters: PriorityFilters;
  /** The search field's own text, as typed. */
  text: string;
  sort: PrioritySort;
  hidden: string[];
  set: (patch: PriorityFiltersPatch) => void;
};

const NO_HIDDEN: string[] = [];
const NO_FILTERS: PriorityFiltersState = { filters: DEFAULT_FILTERS, text: '', sort: DEFAULT_SORT, hidden: NO_HIDDEN, set: () => {} };
const PriorityFiltersContext = createContext<PriorityFiltersState | null>(null);
/** Provided by the list (app/priorities.tsx PrioritiesView) to everything under it. */
export const PriorityFiltersProvider = PriorityFiltersContext.Provider;

/**
 * The list's filters and their setter, web's shape: `setFilters({ people: [uid] })`
 * replaces only the facets it names and writes the pref. The third item
 * holds the sort, the hidden workspaces and the field's text.
 */
export function usePriorityFilters(): [PriorityFilters, (patch: PriorityFiltersPatch) => void, PriorityFiltersState] {
  const state = useContext(PriorityFiltersContext) ?? NO_FILTERS;
  return [state.filters, state.set, state];
}

/**
 * The filters' one home on the phone, for the list that provides them: the
 * pref (priorities_view.filters, .sort, .hidden; lib/prioritiesList
 * viewOfPref) is the truth, so a change on web shows here and back. Every
 * change but the search text writes it; the text is this screen's state,
 * never stored, and the list filters on it a beat behind.
 */
export function usePriorityFiltersState(): PriorityFiltersState {
  const stored = useInboxStore((s) => s.clientState.ui?.priorities_view);
  // Keyed on what the pref says of the filters, so a write that changes none of it (Compact) keeps the same objects.
  const prefKey = JSON.stringify([stored?.filters ?? null, stored?.sort ?? null, stored?.hidden ?? null]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- prefKey spells out what the view is read from
  const opened = useMemo(() => viewOfPref(stored), [prefKey]);
  const [text, setText] = useState('');
  const q = useDeferredValue(text);
  const filters = useMemo(() => (q ? { ...opened.filters, q } : opened.filters), [opened.filters, q]);
  const latest = useRef(opened);
  latest.current = opened;
  const set = useCallback((patch: PriorityFiltersPatch) => {
    if (patch.q !== undefined) setText(patch.q);
    const current = useInboxStore.getState().clientState.ui?.priorities_view;
    const next = prefAfter(current, latest.current, patch);
    if (next) useInboxStore.getState().updateClientUI({ priorities_view: next });
  }, []);
  return useMemo(() => ({ filters, text, sort: opened.sort, hidden: opened.hidden, set }), [filters, text, opened.sort, opened.hidden, set]);
}
