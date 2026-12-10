import { describe, expect, it } from "bun:test";
import {
  action,
  applySyncTable,
  createLocalFirstStore,
  createPersistence,
  makeCollectionSig,
  makeUseTrackedStore,
  rowSigExcluding,
  stableRefId,
  sync,
  useCoarseNow,
  type PlatformConfig,
} from "./index";

// End to end through the public surface: an optimistic write lands
// synchronously, dispatches, and defends itself against the contradicting
// server push that follows.

const SERVER_ID = "a".repeat(32);

const CONFIG: PlatformConfig = {
  dbName: "platform-smoke",
  dbVersion: 1,
  registry: {
    items: {
      persistence: { kind: "collection", key: "items" },
      localFirst: true,
      dispatchTable: { table: "item_rows", kind: "collection" },
    },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
};

type State = {
  items: Record<string, any>;
  pending: Record<string, any>;
  create: (id: string, title: string) => void;
  rename: (id: string, title: string) => void;
  syncItems: (rows: any[]) => void;
};

function makeStore(config: PlatformConfig = CONFIG) {
  const dispatched: any[] = [];
  const platform = createLocalFirstStore<State>(config, () => ({
    items: {},
    pending: {},
    create: action(function (this: any, id: string, title: string) {
      this.items[id] = { _id: id, title };
    }),
    rename: action(function (this: any, id: string, title: string) {
      this.items[id].title = title;
    }),
    syncItems: sync(function (this: any, rows: any[]) {
      platform.syncEngine.syncTable(this, "items", rows);
    }),
  }));
  platform.useStore.getState()._setDispatch(async (a, args, patches) => {
    dispatched.push({ action: a, args, patches });
    return {};
  });
  return { platform, dispatched };
}

describe("public surface", () => {
  it("exports the engine, the recipes and the render-cost tools", () => {
    expect(typeof createLocalFirstStore).toBe("function");
    expect(typeof createPersistence).toBe("function");
    expect(typeof applySyncTable).toBe("function");
    expect(typeof makeUseTrackedStore).toBe("function");
    expect(typeof useCoarseNow).toBe("function");
    expect(typeof makeCollectionSig).toBe("function");
    expect(typeof rowSigExcluding).toBe("function");
    expect(typeof stableRefId).toBe("function");
  });

  it("keeps an optimistic write until the server echoes it", async () => {
    const { platform, dispatched } = makeStore();
    const store = platform.useStore;

    store.getState().create(SERVER_ID, "draft");
    expect(store.getState().pending[`items:${SERVER_ID}`]).toMatchObject({ type: "include" });

    store.getState().rename(SERVER_ID, "mine");
    expect(store.getState().items[SERVER_ID].title).toBe("mine");
    expect(store.getState().pending[`items:${SERVER_ID}:title`]).toMatchObject({ value: "mine" });

    // A contradicting push before the write is acknowledged loses.
    store.getState().syncItems([{ _id: SERVER_ID, title: "theirs", updated_at: 1 }]);
    expect(store.getState().items[SERVER_ID].title).toBe("mine");

    // The write reached the server as a patch on the mapped table.
    await new Promise((r) => setTimeout(r, 5));
    expect(dispatched.at(-1).patches).toEqual({ item_rows: { [SERVER_ID]: { title: "mine" } } });

    // A push older than the row shown still loses after the acknowledgement.
    store.getState().syncItems([{ _id: SERVER_ID, title: "older", updated_at: 0 }]);
    expect(store.getState().items[SERVER_ID].title).toBe("mine");

    // The echo retires the lock.
    store.getState().syncItems([{ _id: SERVER_ID, title: "mine", updated_at: 2 }]);
    expect(store.getState().items[SERVER_ID].title).toBe("mine");
    expect(store.getState().pending[`items:${SERVER_ID}:title`]).toBeUndefined();
  });

  it("tester F9: once the write is acknowledged, the server's newer value wins and the lock goes", async () => {
    // Another client overwrote the write before any push showed it: no echo
    // ever comes, and a lock waiting for one showed the stale value forever.
    const { platform } = makeStore();
    const store = platform.useStore;
    store.getState().syncItems([{ _id: SERVER_ID, title: "start", updated_at: 1 }]);
    store.getState().rename(SERVER_ID, "mine");
    await new Promise((r) => setTimeout(r, 5));
    store.getState().syncItems([{ _id: SERVER_ID, title: "theirs", updated_at: 3 }]);
    expect(store.getState().items[SERVER_ID].title).toBe("theirs");
    expect(store.getState().pending[`items:${SERVER_ID}:title`]).toBeUndefined();
  });

  it("landLocksOnAck false: an acknowledged write keeps its lock until the echo, for an app that retires locks itself", async () => {
    const { platform } = makeStore({ ...CONFIG, landLocksOnAck: false });
    const store = platform.useStore;
    store.getState().syncItems([{ _id: SERVER_ID, title: "start", updated_at: 1 }]);
    store.getState().rename(SERVER_ID, "mine");
    await new Promise((r) => setTimeout(r, 5));
    expect(store.getState().pending[`items:${SERVER_ID}:title`]).toMatchObject({ value: "mine" });
    expect(store.getState().pending[`items:${SERVER_ID}:title`].landed).toBeUndefined();
    store.getState().syncItems([{ _id: SERVER_ID, title: "start", updated_at: 1 }]);
    expect(store.getState().items[SERVER_ID].title).toBe("mine");
    store.getState().syncItems([{ _id: SERVER_ID, title: "mine", updated_at: 2 }]);
    expect(store.getState().pending[`items:${SERVER_ID}:title`]).toBeUndefined();
  });

  it("hands the dispatch function the lock ids its send planted", async () => {
    const { platform } = makeStore();
    const store = platform.useStore;
    const metas: any[] = [];
    store.getState()._setDispatch(async (_a, _args, _p, _r, _c, meta) => { metas.push(meta); return {}; });
    store.getState().syncItems([{ _id: SERVER_ID, title: "start", updated_at: 1 }]);
    store.getState().rename(SERVER_ID, "mine");
    await new Promise((r) => setTimeout(r, 5));
    const lock = store.getState().pending[`items:${SERVER_ID}:title`]?.lock;
    expect(lock).toBeDefined();
    expect(metas.at(-1)).toEqual({ locks: [{ key: `items:${SERVER_ID}:title`, lock }] });
  });

  it("reports persistence as unavailable outside a browser", () => {
    const persistence = createPersistence(CONFIG, {
      getState: () => ({}),
      setState: () => {},
    });
    expect(persistence.available).toBe(false);
    expect(persistence.cache).toBeNull();
  });
});

describe("tester F9 follow-up: a landed lock and stale pushes (probe-landed-stale)", () => {
  // A client edit does not bump updated_at, so a stale push of the pre-edit
  // row carries the version the screen already shows. With the version the
  // write produced (from its acknowledgement), only a push at or after it is
  // the server's word.
  const ID = "b".repeat(32);
  function probe(ack: unknown) {
    const store = createLocalFirstStore<any>(
      { ...CONFIG, syncRegistry: { items: { kind: "collection", isDelta: true } } },
      () => ({
        items: {}, pending: {},
        seed: sync(function (this: any) { this.items[ID] = { _id: ID, n: 0, updated_at: 5 }; }),
        edit: action(function (this: any) { this.items[ID].n = 2; }),
        feed: sync(function (this: any, row: any) { store.syncEngine.syncTable(this, "items", [{ _id: ID, ...row }], { isDelta: true }); }),
      }),
      { lockManager: null, retryDelays: [] } as any,
    );
    const s = () => store.useStore.getState();
    s()._setDispatch(async () => ack);
    s().seed();
    s().edit();
    return { s, n: () => s().items[ID].n, lock: () => s().pending[`items:${ID}:n`] };
  }

  it("with the version in the ack, a stale push never reverts the screen", async () => {
    const { s, n, lock } = probe({ versions: { item_rows: { [ID]: 6 } } });
    await new Promise((r) => setTimeout(r, 5));
    expect(lock()).toMatchObject({ landed: true, landedAt: 6 });
    s().feed({ n: 0, updated_at: 5 });
    expect(n()).toBe(2);
    s().feed({ n: 7, updated_at: 6 });
    expect(n()).toBe(7);
    expect(lock()).toBeUndefined();
  });

  it("with the version in the ack, the echo retires the lock and a later stale push is the server's old row", async () => {
    const { s, n, lock } = probe({ versions: { item_rows: { [ID]: 6 } } });
    await new Promise((r) => setTimeout(r, 5));
    s().feed({ n: 2, updated_at: 6 });
    expect(lock()).toBeUndefined();
    expect(n()).toBe(2);
  });

  it("without a version, the transport's ordering is relied on: a push not older than the row shown is the server's word", async () => {
    const { s, n, lock } = probe(undefined);
    await new Promise((r) => setTimeout(r, 5));
    expect(lock()).toMatchObject({ landed: true });
    expect(lock().landedAt).toBeUndefined();
    s().feed({ n: 0, updated_at: 4 });
    expect(n()).toBe(2);
    s().feed({ n: 7, updated_at: 5 });
    expect(n()).toBe(7);
  });
});

describe("tester F14: an equal value is no echo while an older send of the cell is unsettled", () => {
  // A (done=true) is sent, then B (done=false). A push from before A lands
  // shows false, which equals B: it retired B's lock while B was in flight,
  // A's echo then showed true, the user's rewrite to true changed nothing on
  // screen and never went out, and B landed last.
  it("the lock stays until the older send settles, and a rewrite still goes out", async () => {
    const ID = "c".repeat(32);
    const sent: any[] = [];
    const held: Array<() => void> = [];
    const store = createLocalFirstStore<any>(
      { ...CONFIG, syncRegistry: { items: { kind: "collection" } } },
      () => ({
        items: {}, pending: {},
        feed: sync(function (this: any, rows: any[]) { store.syncEngine.syncTable(this, "items", rows); }),
        setDone: action(function (this: any, v: boolean) { this.items[ID].done = v; }),
      }),
      { lockManager: null, retryDelays: [] } as any,
    );
    const s = () => store.useStore.getState();
    s()._setDispatch((_a: string, _args: any, patches: any) => { sent.push(patches); return new Promise((r) => held.push(() => r({}))); });
    s().feed([{ _id: ID, done: false, updated_at: 1 }]);
    s().setDone(true);
    s().setDone(false);
    s().feed([{ _id: ID, done: false, updated_at: 1 }]);
    expect(s().pending[`items:${ID}:done`]).toMatchObject({ value: false, behind: true });
    held[0]!();
    await new Promise((r) => setTimeout(r, 5));
    expect(s().pending[`items:${ID}:done`]?.behind).toBeUndefined();
    s().feed([{ _id: ID, done: true, updated_at: 2 }]);
    expect(s().items[ID].done).toBe(false);
    s().setDone(true);
    expect(sent.at(-1)).toEqual({ item_rows: { [ID]: { done: true } } });
  });
});

describe("review 3: a lock a refusal brings back is not stuck", () => {
  // n=1, n=2, n=3; the first two are acknowledged while the third is out,
  // then the third is refused. The rollback restored n=2's lock still marked
  // behind, its tracker gone and its acknowledgement skipped while displaced:
  // neither its echo nor a newer server value retired it.
  it("the restored lock has landed and yields to the server", async () => {
    const ID = "d".repeat(32);
    const answers: Array<(v: any) => void> = [];
    const fails: Array<(e: any) => void> = [];
    const store = createLocalFirstStore<any>(
      { ...CONFIG, syncRegistry: { items: { kind: "collection" } } },
      () => ({
        items: {}, pending: {},
        feed: sync(function (this: any, rows: any[]) { store.syncEngine.syncTable(this, "items", rows); }),
        setN: action(function (this: any, v: number) { this.items[ID].n = v; }),
      }),
      { lockManager: null, retryDelays: [] } as any,
    );
    const s = () => store.useStore.getState();
    s()._setDispatch(() => new Promise((res, rej) => { answers.push(res); fails.push(rej); }));
    s().feed([{ _id: ID, n: 0, updated_at: 1 }]);
    s().setN(1);
    s().setN(2);
    s().setN(3);
    answers[0]!({});
    answers[1]!({});
    await new Promise((r) => setTimeout(r, 5));
    fails[2]!(new Error("Uncaught Error: not yours"));
    await new Promise((r) => setTimeout(r, 10));
    const lock = s().pending[`items:${ID}:n`];
    expect(lock?.value).toBe(2);
    expect(lock?.behind).toBeUndefined();
    expect(lock?.landed).toBe(true);
    s().feed([{ _id: ID, n: 4, updated_at: 3 }]);
    expect(s().items[ID].n).toBe(4);
    expect(s().pending[`items:${ID}:n`]).toBeUndefined();
  });
});
