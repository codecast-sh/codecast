import { afterEach, describe, expect, it } from "bun:test";
import { create } from "zustand";
import { __createInboxStoreForTests, chipBucketFilters, chipProjectFilters, projectAxisKeys, projectOfFromState, useInboxStore } from "../inboxStore";
import { RAIL_FILTER_KEY, readSavedRailFilter, watchRailFilter, type RailFilterState } from "../railFilterPersist";

function memoryStorage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
}

const keysOf = (st: any) => { const projectOf = projectOfFromState(st); return (s: any) => projectAxisKeys(s, projectOf); };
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
    stops.push(watchRailFilter(useInboxStore as any, keysOf, storage));
    const st = useInboxStore.getState();
    st.setChipFilter([{ id: "b1", exclude: true }, { id: "b2", exclude: false }], [{ id: "web", path: "/src/web", exclude: false }, { id: "mc:dev1", path: null, exclude: true }]);
    st.setShowFavorites(true);
    const written = filterOf(useInboxStore.getState());
    expect(readSavedRailFilter(storage)).toEqual(written);

    const fresh = __createInboxStoreForTests();
    expect(filterOf(fresh.getState()).labels).toEqual([]);
    stops.push(watchRailFilter(fresh as any, keysOf, storage));
    expect(filterOf(fresh.getState())).toEqual(written);
    expect(fresh.getState().bucketFilterExclude).toBe(true);
    expect(fresh.getState().projectFilterExclude).toBe(false);
    expect(fresh.getState().activeProjectPath).toBe("/src/web");
  });

  it("clearing the filter and leaving Favorites removes the saved entry", () => {
    const storage = memoryStorage();
    stops.push(watchRailFilter(useInboxStore as any, keysOf, storage));
    useInboxStore.getState().setActiveBucketFilter("b1");
    expect(storage.m.has(RAIL_FILTER_KEY)).toBe(true);
    useInboxStore.getState().setActiveBucketFilter(null);
    expect(storage.m.has(RAIL_FILTER_KEY)).toBe(false);
  });

  it("without localStorage (the phone) nothing is restored or written", () => {
    const store = create<RailFilterState>(() => ({ activeBucketFilter: null }));
    stops.push(watchRailFilter(store, keysOf, null));
    store.setState({ activeBucketFilter: "b1" });
    expect(store.getState().activeBucketFilter).toBe("b1");
  });
});

describe("a restored term that points at nothing drops out", () => {
  const saved = {
    labels: [{ id: "gone", exclude: false }, { id: "b1", exclude: false }],
    projects: [{ id: "web", path: "/src/web", exclude: false }, { id: "oldfolder", path: "/src/old", exclude: false }, { id: "pr:3", path: null, exclude: false }],
    favorites: false,
  };
  const session = { _id: "s1", git_root: "/src/web", project_path: "/src/web" };

  function boot() {
    const storage = memoryStorage();
    storage.setItem(RAIL_FILTER_KEY, JSON.stringify(saved));
    const store = create<RailFilterState>(() => ({ clientStateInitialized: false, buckets: {}, sessions: {} }));
    stops.push(watchRailFilter(store, keysOf, storage));
    return { store, storage };
  }

  it("is restored whole at boot, then the stale label and folder drop once labels and sessions load; a Top N stays", () => {
    const { store, storage } = boot();
    expect(filterOf(store.getState())).toEqual(saved);
    // Hydrated but nothing loaded yet: nothing can be judged, nothing drops.
    store.setState({ clientStateInitialized: true });
    expect(filterOf(store.getState())).toEqual(saved);
    store.setState({ buckets: { b1: { _id: "b1" } } });
    expect(chipBucketFilters(store.getState() as any)).toEqual([{ id: "b1", exclude: false }]);
    expect(chipProjectFilters(store.getState() as any).map((t) => t.id)).toEqual(["web", "oldfolder", "pr:3"]);
    store.setState({ sessions: { s1: session } });
    expect(chipProjectFilters(store.getState() as any).map((t) => t.id)).toEqual(["web", "pr:3"]);
    // The pruned filter is what is saved for the next reload.
    expect(readSavedRailFilter(storage)).toEqual({ labels: [{ id: "b1", exclude: false }], projects: [saved.projects[0], saved.projects[2]], favorites: false });
  });

  it("a filter the person changes before the data loads is theirs and is never pruned", () => {
    const { store } = boot();
    store.setState({ activeBucketFilter: "gone", extraBucketFilters: [] });
    store.setState({ clientStateInitialized: true, buckets: { b1: { _id: "b1" } }, sessions: { s1: session } });
    expect(store.getState().activeBucketFilter).toBe("gone");
  });

  it("a later deletion is not pruned by this: only what was restored is judged", () => {
    const { store } = boot();
    store.setState({ clientStateInitialized: true, buckets: { b1: { _id: "b1" } }, sessions: { s1: session } });
    store.setState({ activeBucketFilter: "b1", extraBucketFilters: [], buckets: {} });
    expect(store.getState().activeBucketFilter).toBe("b1");
  });
});
