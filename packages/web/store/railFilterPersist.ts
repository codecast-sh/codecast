// The rail's filter terms (both axes, each with its own exclude flag and a
// folder's path) and the Favorites view, kept per device in localStorage so a
// reload opens the rail as it was left. Group, Sort and the rest of the
// rail's settings are synced prefs and need nothing here. Where localStorage
// does not exist (the phone), nothing is read or written.
// Relative imports only: the phone bundles this file.
import { chipBucketFilters, chipProjectFilters, writeBucketTerms, writeProjectTerms, type BucketFilterTerm, type ChipFilterFields, type ProjectFilterTerm } from "./filterTerms";

export const RAIL_FILTER_KEY = "codecast-rail-filter";

export type SavedRailFilter = { labels: BucketFilterTerm[]; projects: ProjectFilterTerm[]; favorites: boolean };

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;
const deviceStorage = (): Storage | null => (typeof localStorage === "undefined" ? null : localStorage);

/** The store fields this module reads and writes. */
export type RailFilterState = ChipFilterFields & { showFavorites?: boolean };

type RailStore<S extends RailFilterState> = {
  getState: () => S;
  setState: (partial: Partial<S>) => void;
  subscribe: (listener: (state: S, prev: S) => void) => () => void;
};

const isTerm = (t: any): t is BucketFilterTerm => !!t && typeof t.id === "string" && t.id.length > 0;

export function readSavedRailFilter(storage: Storage | null = deviceStorage()): SavedRailFilter | null {
  try {
    const raw = storage?.getItem(RAIL_FILTER_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw);
    return {
      labels: (Array.isArray(v?.labels) ? v.labels : []).filter(isTerm).map((t: any) => ({ id: t.id, exclude: !!t.exclude })),
      projects: (Array.isArray(v?.projects) ? v.projects : []).filter(isTerm).map((t: any) => ({ id: t.id, path: typeof t.path === "string" ? t.path : null, exclude: !!t.exclude })),
      favorites: v?.favorites === true,
    };
  } catch {
    return null;
  }
}

export function savedRailFilterOf(state: RailFilterState): SavedRailFilter {
  return {
    labels: chipBucketFilters(state).map((t) => ({ id: t.id, exclude: !!t.exclude })),
    projects: chipProjectFilters(state).map((t) => ({ id: t.id, path: t.path ?? null, exclude: !!t.exclude })),
    favorites: !!state.showFavorites,
  };
}

const isEmpty = (f: SavedRailFilter) => !f.labels.length && !f.projects.length && !f.favorites;

export function writeSavedRailFilter(filter: SavedRailFilter, storage: Storage | null = deviceStorage()): void {
  try {
    if (isEmpty(filter)) storage?.removeItem(RAIL_FILTER_KEY);
    else storage?.setItem(RAIL_FILTER_KEY, JSON.stringify(filter));
  } catch {}
}

/** The store fields a saved filter restores to. */
export function railFilterFields(filter: SavedRailFilter): ChipFilterFields & { showFavorites: boolean } {
  const fields: ChipFilterFields & { showFavorites: boolean } = { showFavorites: filter.favorites };
  writeBucketTerms(fields, filter.labels);
  writeProjectTerms(fields, filter.projects);
  return fields;
}

/** A scope a page imposes on the rail (a project page's own folder) is the
 *  page's, not the person's: while the filter is exactly that scope, what is
 *  saved is the person's filter from underneath it, so a reload or a closed
 *  tab never keeps the page's scope. */
export type RailPageScope = { imposed: (state: RailFilterState) => boolean; underneath: Pick<SavedRailFilter, "labels" | "projects"> };
let pageScope: RailPageScope | null = null;
export function setRailPageScope(scope: RailPageScope | null): void {
  pageScope = scope;
}

/** Restore the saved filter into `store` now (before anything paints) and
 *  save every change after. A restored term that points at nothing any more
 *  (a deleted label, a folder no session is in) stays: the Filter button
 *  names it with its ×, so why the list is empty is on screen and one click
 *  from gone. Judging staleness here would need data that hydrates late
 *  (projects are deferred) and dropped good terms for good. */
export function watchRailFilter<S extends RailFilterState>(store: RailStore<S>, storage: Storage | null = deviceStorage()): () => void {
  if (!storage) return () => {};
  const saved = readSavedRailFilter(storage);
  if (saved && !isEmpty(saved)) store.setState(railFilterFields(saved) as Partial<S>);
  let last = JSON.stringify(savedRailFilterOf(store.getState()));
  return store.subscribe((state, prev) => {
    const filterChanged =
      state.activeBucketFilter !== prev.activeBucketFilter || state.bucketFilterExclude !== prev.bucketFilterExclude || state.extraBucketFilters !== prev.extraBucketFilters ||
      state.activeProjectFilter !== prev.activeProjectFilter || state.activeProjectPath !== prev.activeProjectPath || state.projectFilterExclude !== prev.projectFilterExclude ||
      state.extraProjectFilters !== prev.extraProjectFilters || state.showFavorites !== prev.showFavorites;
    if (!filterChanged) return;
    const shown = savedRailFilterOf(state);
    const next = pageScope?.imposed(state) ? { ...shown, labels: pageScope.underneath.labels, projects: pageScope.underneath.projects } : shown;
    const sig = JSON.stringify(next);
    if (sig === last) return;
    last = sig;
    writeSavedRailFilter(next, storage);
  });
}
