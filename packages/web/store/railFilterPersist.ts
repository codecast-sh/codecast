// The rail's filter terms (both axes, each with its own exclude flag and a
// folder's path) and the Favorites view, kept per device in localStorage so a
// reload opens the rail as it was left. Group, Sort and the rest of the
// rail's settings are synced prefs and need nothing here. Where localStorage
// does not exist (the phone), nothing is read or written. A restored term
// that points at nothing any more (a deleted label, a folder no session is
// in) is dropped once the store can tell, rather than hiding the whole list.
// Relative imports only: the phone bundles this file.
import { chipBucketFilters, chipProjectFilters, filterTermKind, writeBucketTerms, writeProjectTerms, type BucketFilterTerm, type ChipFilterFields, type ProjectFilterTerm } from "./filterTerms";

export const RAIL_FILTER_KEY = "codecast-rail-filter";

export type SavedRailFilter = { labels: BucketFilterTerm[]; projects: ProjectFilterTerm[]; favorites: boolean };

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;
const deviceStorage = (): Storage | null => (typeof localStorage === "undefined" ? null : localStorage);

/** The store fields this module reads and writes, and what it judges staleness against. */
export type RailFilterState = ChipFilterFields & {
  showFavorites?: boolean;
  clientStateInitialized?: boolean;
  buckets?: Record<string, unknown>;
  sessions?: Record<string, any>;
};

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

/** Which terms still point at something. Labels are judged against the label
 *  collection; every project-axis kind but priority against the keys the
 *  loaded sessions answer to. A Top N term always stands: its chip shows
 *  even while nothing ranks there. */
export function liveRailTerms(
  filter: Pick<SavedRailFilter, "labels" | "projects">,
  known: { labelExists: (id: string) => boolean; projectKeyLive: (id: string) => boolean },
): Pick<SavedRailFilter, "labels" | "projects"> {
  return {
    labels: filter.labels.filter((t) => known.labelExists(t.id)),
    projects: filter.projects.filter((t) => filterTermKind("project", t.id) === "priority" || known.projectKeyLive(t.id)),
  };
}

const sigOf = (f: SavedRailFilter) => JSON.stringify(f);

/** Restore the saved filter into `store` now (before anything paints), save
 *  every change after, and drop restored terms that point at nothing once
 *  the store has hydrated and holds labels (for the label axis) or sessions
 *  (for the project axis). A filter the person changes before that is theirs
 *  and is never pruned. `sessionKeys` gives the project-axis keys a session
 *  answers to (inboxStore's projectAxisKeys). */
export function watchRailFilter<S extends RailFilterState>(
  store: RailStore<S>,
  sessionKeys: (state: S) => (session: any) => readonly string[],
  storage: Storage | null = deviceStorage(),
): () => void {
  if (!storage) return () => {};
  const saved = readSavedRailFilter(storage);
  if (saved && !isEmpty(saved)) store.setState(railFilterFields(saved) as Partial<S>);
  let labelsJudged = !saved?.labels.length;
  let projectsJudged = !saved?.projects.some((t) => filterTermKind("project", t.id) !== "priority");
  // The filter as restored, until both axes are judged or the person changes it.
  let restored = labelsJudged && projectsJudged ? null : sigOf(savedRailFilterOf(store.getState()));
  let last = sigOf(savedRailFilterOf(store.getState()));

  const judge = (state: S) => {
    if (restored === null) return;
    const current = savedRailFilterOf(state);
    if (sigOf(current) !== restored) { restored = null; return; }
    if (!state.clientStateInitialized) return;
    const labelsReady = !labelsJudged && Object.keys(state.buckets ?? {}).length > 0;
    const projectsReady = !projectsJudged && Object.keys(state.sessions ?? {}).length > 0;
    if (!labelsReady && !projectsReady) return;
    let keys: Set<string> | null = null;
    const projectKeyLive = (id: string) => {
      if (!keys) {
        const of = sessionKeys(state);
        keys = new Set(Object.values(state.sessions ?? {}).flatMap((s) => of(s)));
      }
      return keys.has(id);
    };
    const live = liveRailTerms(current, { labelExists: (id) => !!state.buckets?.[id], projectKeyLive });
    const next = {
      labels: labelsReady ? live.labels : current.labels,
      projects: projectsReady ? live.projects : current.projects,
    };
    labelsJudged ||= labelsReady;
    projectsJudged ||= projectsReady;
    if (labelsJudged && projectsJudged) restored = null;
    if (next.labels.length === current.labels.length && next.projects.length === current.projects.length) return;
    const fields: ChipFilterFields = {};
    writeBucketTerms(fields, next.labels);
    writeProjectTerms(fields, next.projects);
    if (restored !== null) restored = sigOf({ ...current, ...next });
    store.setState(fields as Partial<S>);
  };

  judge(store.getState());
  return store.subscribe((state, prev) => {
    const filterChanged =
      state.activeBucketFilter !== prev.activeBucketFilter || state.bucketFilterExclude !== prev.bucketFilterExclude || state.extraBucketFilters !== prev.extraBucketFilters ||
      state.activeProjectFilter !== prev.activeProjectFilter || state.activeProjectPath !== prev.activeProjectPath || state.projectFilterExclude !== prev.projectFilterExclude ||
      state.extraProjectFilters !== prev.extraProjectFilters || state.showFavorites !== prev.showFavorites;
    if (filterChanged) {
      const sig = sigOf(savedRailFilterOf(state));
      if (sig !== last) {
        last = sig;
        writeSavedRailFilter(savedRailFilterOf(state), storage);
      }
    }
    if (restored !== null && (filterChanged || state.clientStateInitialized !== prev.clientStateInitialized || state.buckets !== prev.buckets || state.sessions !== prev.sessions)) judge(state);
  });
}
