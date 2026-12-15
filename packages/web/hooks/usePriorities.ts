// Priorities (convex priorities.ts): the feeders and reader of the `priorities`
// collection, and the person's controls with their put-back on a refusal.
// priorities.list over every workspace the viewer holds feeds it: live while
// /priorities is open (useSyncPriorities), polled by the sync host's feeders
// otherwise (useSyncInboxPriorities; hooks/usePriorityFeeds says why). The
// active workspace's pass timing is its own small query.
import { createContext, useCallback, useContext, useDeferredValue, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import { serverErrorText } from "../lib/errorCause";
import { listMeta, prioritySig, withLiveRanks, type PriorityListMeta, type PriorityRow, type PriorityWrites } from "../lib/priorities";
import { priorityWrites } from "../lib/priorityWrites";
import { livePlansSig, liveTasksSig } from "../lib/priorityLive";
import { withHomeItems, type PriorityDetailRow } from "../lib/priorityDetail";
import type { CallsWaiting } from "../lib/calls/followThrough";
import { DEFAULT_GROUP_BY, type GroupBy } from "../lib/prioritySections";
import {
  DEFAULT_FILTERS, DEFAULT_SORT, FILTER_PARAMS, filterParams, namesFilters, parseFilterParams, rememberedFilters, storedFilters, storedSort,
  type PriorityFilters, type PrioritySort,
  isSleeping,
} from "../lib/priorityFilters";
import { useMountEffect } from "./useMountEffect";
import { useWatchEffect } from "./useWatchEffect";
import { useInboxStore } from "../store/inboxStore";
import { useAnyWorkspaceFeature } from "../lib/teamFeatures";
import { isRefusedDispatchError } from "../store/mutativeMiddleware";
// Installs sonner as the undo notifier, which raises a check-off's Undo receipt (lib/priorityWrites).
import "../store/undoStack";
import { usePollPriorities } from "./usePriorityFeeds";
import { useQueryNoThrow } from "./useQueryNoThrow";
import { useServerAuthSettled } from "./useServerAuthSettled";
import { useNowWhen } from "./useCoarseNow";
import { useActiveWorkspaceKey, useWorkspacesCollection } from "./useWorkspaceCollection";

const api = _api as any;

/**
 * The priorities the inbox sorts by in its Priorities view and filters by in
 * its Top 3 / 5 / 10, while any workspace the viewer holds has the feature on:
 * the filter is offered in every view, so the ranks it reads stay fresh in
 * every view, a minute at most behind (polled, usePollPriorities). Mounted in
 * the sync host's feeders (DashboardLayout HostFeeders), so the host feeds
 * them whether or not its own window draws the inbox panel; followers read the
 * replicated rows. The same call as /priorities, so neither one's snapshot
 * drops the other's rows.
 */
export function useSyncInboxPriorities() {
  usePollPriorities(useAnyWorkspaceFeature("priorities"));
}

/** When the active workspace's pass runs (priorities.timing): its own small subscription, so a workspace switch never re-runs the list. It only enriches the header. */
export function usePriorityListMeta(): PriorityListMeta {
  const workspace = useActiveWorkspaceKey();
  const settled = useServerAuthSettled();
  const { data } = useQueryNoThrow(api.priorities.timing, settled && workspace ? { workspace } : "skip", { remember: true });
  return listMeta(data as PriorityListMeta | null | undefined);
}

const NO_WAITING: CallsWaiting = {};

/** Which people each named call of a workspace is still on its way to (priorities.callsWaiting): the calls board's "Allocating priorities". It only enriches the board. */
export function useCallsWaiting(workspace: string | null, callIds: string[]): CallsWaiting {
  const settled = useServerAuthSettled();
  const key = [...new Set(callIds)].sort().join(",");
  const args = useMemo(() => (settled && workspace && key ? { workspace, transcript_ids: key.split(",") } : "skip"), [settled, workspace, key]);
  const { data } = useQueryNoThrow(api.priorities.callsWaiting, args, { remember: true });
  return (data as CallsWaiting | null | undefined) ?? NO_WAITING;
}

/** Every workspace the viewer holds: each of their teams, and their own. */
export function useHeldWorkspaceKeys(): string[] {
  const teams = useInboxStore((s) => (s.teams ?? []).map((t: any) => `team:${t._id}`).join("\n"));
  const personal = useInboxStore((s) => (s.currentUser?._id ? `user:${s.currentUser._id}` : ""));
  return useMemo(() => [...(teams ? teams.split("\n") : []), ...(personal ? [personal] : [])], [teams, personal]);
}

/** Which rows sleep at `now`: the clock below re-renders only when one wakes (or a snooze passes). */
const sleepingSig = (rows: readonly PriorityRow[]) => (now: number) => rows.filter((r) => isSleeping(r, now)).map((r) => r.short_id).join(",");

/**
 * Reader: the priorities in every workspace the viewer holds, waking on what a
 * row paints and on the store's rows of the tasks they link (lib/priorityLive,
 * so a task closed here moves its priority at once), the viewer's ranks read
 * live from their places. A sleeping priority holds no rank (lib/priorityFilters
 * isSleeping), so when its snooze passes the ranks are read again on the clock:
 * it is back in its place within half a minute, with no reload.
 */
export function usePriorities(): PriorityRow[] {
  const rows = useWorkspacesCollection<PriorityRow>("priorities", prioritySig, useHeldWorkspaceKeys());
  const now = useNowWhen(sleepingSig(rows), 30_000);
  const tasks = useInboxStore((s) => liveTasksSig(s.tasks as Record<string, any>));
  const plans = useInboxStore((s) => livePlansSig(s.plans as Record<string, any>));
  // A priority's items live on its detail while its page holds them (lib/priorities itemsHome): a per-window collection that changes only on a `show` push or a write.
  const details = useInboxStore((s) => s.priorityDetails as Record<string, PriorityDetailRow> | undefined);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the signatures stand in for the churny tasks and plans collections read through getState; `now` moves only when a row wakes
  return useMemo(() => withLiveRanks(rows.map((r) => withHomeItems(r, details, useInboxStore.getState().tasks, useInboxStore.getState().plans as Record<string, any>))), [rows, tasks, plans, now, details]);
}

/** The viewer's view of /priorities (components/priorities/PrioritiesToolbar): the grouping as stored, Compact, folded headings (lib/priorityGlance), and whether the Completed timeline shows and starts expanded. The workspaces turned off, the filters and the sort are the address's (usePriorityFiltersState). */
export type PrioritiesViewPrefs = { groupBy: unknown; compact: boolean; collapsed: string[]; showCompleted: boolean; completedOpen: boolean; recentOpen: boolean };
export type PrioritiesViewPatch = Partial<{ hidden: string[]; group_by: GroupBy; compact: boolean; collapsed: string[]; show_completed: boolean; completed_open: boolean; recent_open: boolean; filters: Omit<PriorityFilters, "q">; sort: PrioritySort }>;

const NO_HIDDEN: string[] = [];
const NO_COLLAPSED: string[] = [];

/** The viewer's view of /priorities and its setter, from the ui prefs bag (one stamped key, written whole). */
export function usePrioritiesView(): [PrioritiesViewPrefs, (patch: PrioritiesViewPatch) => void] {
  const stored = useInboxStore((s) => s.clientState.ui?.priorities_view);
  const updateClientUI = useInboxStore((s) => s.updateClientUI);
  const groupBy = stored?.group_by ?? DEFAULT_GROUP_BY;
  const compact = !!stored?.compact;
  const collapsed = stored?.collapsed ?? NO_COLLAPSED;
  // The Completed timeline shows unless turned off; its last week's entries start open unless Expand recently completed is off, every one when Expand completed is on.
  const showCompleted = stored?.show_completed !== false;
  const completedOpen = !!stored?.completed_open;
  const recentOpen = stored?.recent_open !== false; // on unless turned off
  const view = useMemo(() => ({ groupBy, compact, collapsed, showCompleted, completedOpen, recentOpen }), [groupBy, compact, collapsed, showCompleted, completedOpen, recentOpen]);
  const set = useCallback((patch: PrioritiesViewPatch) => {
    const current = useInboxStore.getState().clientState.ui?.priorities_view;
    updateClientUI({ priorities_view: { ...current, ...patch } });
  }, [updateClientUI]);
  return [view, set];
}

/** A change to the filters: only the facets named are replaced; `sort` and `hidden` (the workspaces turned off) too. */
export type PriorityFiltersPatch = Partial<PriorityFilters> & { sort?: PrioritySort; hidden?: string[] };

/** The filters as /priorities draws them (lib/priorityFilters), with what the toolbar needs beside them. */
export type PriorityFiltersState = {
  /** `q` follows the search box a beat behind (useDeferredValue), so a key never waits on the list. */
  filters: PriorityFilters;
  /** The search box's own text, as typed. */
  text: string;
  sort: PrioritySort;
  hidden: string[];
  /** Whom filters never chosen show (lib/priorityFilters ownByDefault). */
  own?: string;
  set: (patch: PriorityFiltersPatch) => void;
};

/** Every facet cleared and every workspace shown; the sort stays. */
export const CLEAR_ALL_FILTERS: PriorityFiltersPatch = { ...DEFAULT_FILTERS, hidden: [] };

const NO_FILTERS: PriorityFiltersState = { filters: DEFAULT_FILTERS, text: "", sort: DEFAULT_SORT, hidden: NO_HIDDEN, set: () => {} };
const PriorityFiltersContext = createContext<PriorityFiltersState | null>(null);
/** Provided by the list (components/priorities/PrioritiesPage PrioritiesView) to everything under it. */
export const PriorityFiltersProvider = PriorityFiltersContext.Provider;

/**
 * The list's filters and their setter: `setFilters({ people: [uid] })`
 * replaces only the facets it names, and writes the address and the pref.
 * The third item holds the sort, the hidden workspaces and the box's text.
 */
export function usePriorityFilters(): [PriorityFilters, (patch: PriorityFiltersPatch) => void, PriorityFiltersState] {
  const state = useContext(PriorityFiltersContext) ?? NO_FILTERS;
  return [state.filters, state.set, state];
}

/** How long the search box waits after the last key before it writes its text into the address. */
export const SEARCH_ADDRESS_MS = 400;

/**
 * The filters' one home on web, for the list that provides them. The address
 * is the truth (/priorities?person=…&sort=…; lib/priorityFilters
 * parseFilterParams). An address naming none of them opens the viewer's
 * remembered view (priorities_view.filters, .sort, .hidden) and is rewritten
 * in place to name it, through the router, so a hidden pane rewrites only
 * its own tab. A link's params apply for the visit and write no pref; every
 * change the viewer makes writes both, except the search text, which is
 * never remembered and reaches the address only after a pause in typing.
 * The workspaces turned off are written to the pref only by a change that
 * names them, so a link's `hide` never becomes the viewer's. Filters never
 * chosen show `own` (lib/priorityFilters ownByDefault) and are not written to
 * the address, so they follow the viewer, the pref and the rows as each arrives.
 */
export function usePriorityFiltersState(own?: string): PriorityFiltersState {
  const search = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const address = search.toString();
  const stored = useInboxStore((s) => s.clientState.ui?.priorities_view);
  // Keyed on what each source says, so a pref write that changes none of it (Compact) keeps the same objects.
  const fromAddress = namesFilters(new URLSearchParams(address));
  const sourceKey = fromAddress ? `a|${address}` : `p|${JSON.stringify([stored?.filters ?? null, stored?.sort ?? null, stored?.hidden ?? null, own ?? null])}`;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- sourceKey spells out what the view is read from
  const opened = useMemo(() => (fromAddress
    ? parseFilterParams(new URLSearchParams(address))
    : { filters: storedFilters(stored?.filters, own), sort: storedSort(stored?.sort), hidden: stored?.hidden ?? NO_HIDDEN }), [sourceKey]);

  // The box's text: the address's q on arrival, and again whenever the address's q moves under the page.
  const [text, setText] = useState(opened.filters.q);
  const seenQ = useRef(opened.filters.q);
  if (seenQ.current !== opened.filters.q) {
    seenQ.current = opened.filters.q;
    if (text !== opened.filters.q) setText(opened.filters.q);
  }
  const q = useDeferredValue(text);
  const filters = useMemo(() => (q === opened.filters.q ? opened.filters : { ...opened.filters, q }), [opened.filters, q]);

  const latest = useRef({ opened, text, address, pathname, router, fromAddress });
  latest.current = { opened, text, address, pathname, router, fromAddress };
  const writeAddress = useCallback((f: PriorityFilters, sort: PrioritySort, hidden: readonly string[]) => {
    const { address, pathname, router, fromAddress } = latest.current;
    const params = new URLSearchParams(address);
    for (const k of FILTER_PARAMS) params.delete(k);
    for (const [k, v] of filterParams(f, sort, hidden)) params.set(k, v);
    // A view the address names stays named while a bare address would reopen remembered hidden workspaces mid-visit.
    if (fromAddress && !namesFilters(params) && useInboxStore.getState().clientState.ui?.priorities_view?.hidden?.length) params.set("hide", "");
    const next = params.toString();
    seenQ.current = f.q;
    if (next !== address) router.replace(pathname + (next ? `?${next}` : ""), { scroll: false });
  }, []);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useMountEffect(() => () => { if (pending.current) clearTimeout(pending.current); });

  const set = useCallback((patch: PriorityFiltersPatch) => {
    const { opened, text } = latest.current;
    const { sort = opened.sort, hidden = opened.hidden, ...facets } = patch;
    const next: PriorityFilters = { ...opened.filters, q: text, ...facets };
    if (pending.current) clearTimeout(pending.current);
    pending.current = null;
    if (patch.q !== undefined) setText(patch.q);
    // Typing: the address follows after a pause, and q is never remembered.
    if (Object.keys(patch).every((k) => k === "q")) {
      pending.current = setTimeout(() => {
        pending.current = null;
        const { opened } = latest.current;
        writeAddress({ ...opened.filters, q: next.q }, opened.sort, opened.hidden);
      }, SEARCH_ADDRESS_MS);
      return;
    }
    writeAddress(next, sort, hidden);
    const current = useInboxStore.getState().clientState.ui?.priorities_view;
    useInboxStore.getState().updateClientUI({ priorities_view: { ...current, filters: rememberedFilters(next), sort, ...(patch.hidden !== undefined ? { hidden } : {}) } });
  }, [writeAddress]);

  // A bare address names the remembered view.
  useWatchEffect(() => {
    // Filters never chosen stay out of the address: written, they would hold this visit to a guess made before the pref or the rows arrived.
    if (fromAddress || stored?.filters == null) return;
    writeAddress({ ...opened.filters, q: latest.current.text }, opened.sort, opened.hidden);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  return useMemo(() => ({ filters, text, sort: opened.sort, hidden: opened.hidden, own, set }), [filters, text, opened.sort, opened.hidden, own, set]);
}

const WRITES = priorityWrites((message) => toast.error(message));

/** The store's priority actions (lib/priorityWrites), each put back when the server refuses it, the reason shown as a toast; a check-off also records its undo. */
export function usePriorityWrites(): PriorityWrites {
  return WRITES;
}

/** A pass reads as running from the press until its rows land, for at most this long. */
const RUN_SHOWN_MS = 5 * 60_000;

/**
 * "Run now": one pass in the active workspace through the store action
 * (priorities.run on the server). It reads as running until the pass's rows
 * land; a refusal says the server's reason and ends it.
 */
export function useRunPriorities(rowCount: number): { running: boolean; run: (() => void) | null } {
  const workspace = useActiveWorkspaceKey();
  const [since, setSince] = useState<number | null>(null);
  // Re-rendered by the clock only when "running" would flip.
  const now = useNowWhen((t) => (since != null && rowCount === 0 && t - since < RUN_SHOWN_MS ? "running" : ""), 30_000);
  const run = useCallback(() => {
    if (!workspace) return;
    setSince(Date.now());
    useInboxStore.getState().runPriorities(workspace).catch((e: unknown) => {
      if (!isRefusedDispatchError(e)) return;
      setSince(null);
      toast.error(serverErrorText(e));
    });
  }, [workspace]);
  const running = since != null && rowCount === 0 && Math.max(now, since) - since < RUN_SHOWN_MS;
  return { running, run: workspace ? run : null };
}
