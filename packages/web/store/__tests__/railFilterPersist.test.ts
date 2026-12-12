import { afterEach, describe, expect, it } from "bun:test";
import { create } from "zustand";
import { __createInboxStoreForTests, chipBucketFilters, chipProjectFilters, useInboxStore } from "../inboxStore";
import { RAIL_FILTER_KEY, readSavedRailFilter, watchRailFilter, type RailFilterState } from "../railFilterPersist";

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

const filterOf = (st: any) => ({ labels: chipBucketFilters(st), projects: chipProjectFilters(st), favorites: !!st.showFavorites });

const stops: Array<() => void> = [];
afterEach(() => {
  while (stops.length) stops.pop()!();
  useInboxStore.getState().setChipFilter([], []);
  useInboxStore.getState().setShowFavorites(false);
});

describe("the rail's filter survives a reload", () => {
  it("round trip: the filter and Favorites written by one store come back in a fresh one", () => {
    const storage = memoryStorage();
    stops.push(watchRailFilter(useInboxStore as any, storage));
    const st = useInboxStore.getState();
    st.setChipFilter([{ id: "b1", exclude: true }, { id: "b2", exclude: false }], [{ id: "web", path: "/src/web", exclude: false }, { id: "mc:dev1", path: null, exclude: true }]);
    st.setShowFavorites(true);
    const written = filterOf(useInboxStore.getState());
    expect(readSavedRailFilter(storage)).toEqual(written);

    const fresh = __createInboxStoreForTests();
    expect(filterOf(fresh.getState()).labels).toEqual([]);
    stops.push(watchRailFilter(fresh as any, storage));
    expect(filterOf(fresh.getState())).toEqual(written);
    expect(fresh.getState().bucketFilterExclude).toBe(true);
    expect(fresh.getState().projectFilterExclude).toBe(false);
    expect(fresh.getState().activeProjectPath).toBe("/src/web");
  });

  it("clearing the filter and leaving Favorites removes the saved entry", () => {
    const storage = memoryStorage();
    stops.push(watchRailFilter(useInboxStore as any, storage));
    useInboxStore.getState().setActiveBucketFilter("b1");
    expect(storage.m.has(RAIL_FILTER_KEY)).toBe(true);
    useInboxStore.getState().setActiveBucketFilter(null);
    expect(storage.m.has(RAIL_FILTER_KEY)).toBe(false);
  });

  it("without localStorage (the phone) nothing is restored or written", () => {
    const store = create<RailFilterState>(() => ({ activeBucketFilter: null }));
    const saved = memoryStorage();
    saved.setItem(RAIL_FILTER_KEY, JSON.stringify({ labels: [{ id: "b9", exclude: false }], projects: [], favorites: true }));
    const g = globalThis as any;
    const had = "localStorage" in g;
    const prior = g.localStorage;
    g.localStorage = saved; // what a default-storage watcher would read, were it given one
    try {
      stops.push(watchRailFilter(store, null));
      expect(store.getState().activeBucketFilter).toBeNull();
      expect(store.getState().showFavorites).toBeUndefined();
      store.setState({ activeBucketFilter: "b1" });
      expect(saved.getItem(RAIL_FILTER_KEY)).toContain("b9");
    } finally {
      if (had) g.localStorage = prior;
      else delete g.localStorage;
    }
  });
});

describe("a restored term that points at nothing stays", () => {
  it("survives the reload and the data loading after it, untouched and still saved", () => {
    const saved = {
      labels: [{ id: "gone", exclude: false }, { id: "b1", exclude: true }],
      projects: [{ id: "pj:late", path: null, exclude: false }, { id: "oldfolder", path: "/src/old", exclude: false }],
      favorites: false,
    };
    const storage = memoryStorage();
    storage.setItem(RAIL_FILTER_KEY, JSON.stringify(saved));
    const store = create<RailFilterState & Record<string, unknown>>(() => ({ clientStateInitialized: false, buckets: {}, sessions: {}, projects: {} }));
    stops.push(watchRailFilter(store, storage));
    expect(filterOf(store.getState())).toEqual(saved);
    // Labels and sessions load, projects later (they are deferred): nothing is dropped.
    store.setState({ clientStateInitialized: true, buckets: { b1: { _id: "b1" } }, sessions: { s1: { _id: "s1", project_path: "/src/web" } } });
    store.setState({ projects: { late: { _id: "late" } } });
    expect(filterOf(store.getState())).toEqual(saved);
    expect(readSavedRailFilter(storage)).toEqual(saved);
  });
});
