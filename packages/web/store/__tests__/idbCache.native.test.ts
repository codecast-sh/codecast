import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { create } from "zustand";
import type { RailFilterState } from "../railFilterPersist";

// jsdom/node has no native expo-sqlite, so back the kv-store with an in-memory
// AsyncStorage-compatible shim that mirrors the methods idbCache.native uses.
// NOT via mock.module: the module acquires the store through a guarded
// require() (deliberate — see the OTA-skew comment in idbCache.native.ts), and
// bun's mock.module intercepts only the ESM import path, so the mock never
// attached — the require threw, the guard nulled Storage, and every test read
// empty. The module's catch-path instead picks up this global, set BEFORE the
// import below so the eval-time PERSISTENCE_AVAILABLE const sees it.
const kv = new Map<string, string>();
// Every setItem lands here; a test can hold the gate to simulate a slow disk.
const setItemCalls: string[] = [];
let getAllKeysSyncCalls = 0;
let setItemGate: Promise<void> = Promise.resolve();
(globalThis as any).__CODECAST_TEST_KV_STORAGE__ = {
  async getItem(key: string): Promise<string | null> {
    return kv.has(key) ? (kv.get(key) as string) : null;
  },
  getItemSync(key: string): string | null {
    return kv.has(key) ? (kv.get(key) as string) : null;
  },
  async setItem(key: string, value: string): Promise<void> {
    setItemCalls.push(key);
    await setItemGate;
    kv.set(key, value);
  },
  setItemSync(key: string, value: string): void {
    kv.set(key, value);
  },
  async removeItem(key: string): Promise<void> {
    kv.delete(key);
  },
  removeItemSync(key: string): void {
    kv.delete(key);
  },
  async multiGet(keys: string[]): Promise<[string, string | null][]> {
    return keys.map((k) => [k, kv.has(k) ? (kv.get(k) as string) : null]);
  },
  async getAllKeys(): Promise<string[]> {
    return [...kv.keys()];
  },
  getAllKeysSync(): string[] {
    getAllKeysSyncCalls++;
    return [...kv.keys()];
  },
};

function collectionRows(name: string): any[] {
  const prefix = `col:${name}:`;
  const rows: any[] = [];
  for (const [k, v] of kv) {
    if (k.startsWith(prefix)) rows.push(JSON.parse(v));
  }
  return rows;
}

const {
  writePatchesToIDB,
  loadCache,
  loadCacheSync,
  loadPaintCacheSync,
  enqueueDispatch,
  loadOutbox,
  updateDispatch,
  removeDispatch,
  setHydrating,
  isPersistedStoreKey,
  PERSISTENCE_AVAILABLE,
  _resetPersistedShadow,
  flushPersistence,
  persistPendingMessageChanges,
  loadSplitRows,
  persistSplitRows,
  loadConversationMessages,
  writeConversationMessages,
  writeConversationUserMessages,
  forgetConversation,
  purgeLocalCache,
  setCachePrincipalSource,
  deviceStorage,
} = await import("../idbCache.native");
const { watchRailFilter } = await import("../railFilterPersist");

const { noteSnapshotSync, _resetSnapshotLedger } = await import("../idbCollectionDiff");

describe("idbCache.native", () => {
  beforeEach(() => {
    _resetSnapshotLedger();
    kv.clear();
    setItemCalls.length = 0;
    getAllKeysSyncCalls = 0;
    // The persistence shadow lives at module scope; reset it so a prior test's
    // writes don't make this test's diff think nothing changed.
    _resetPersistedShadow();
    setHydrating(false);
  });

  it("reports persistence available on native", () => {
    expect(PERSISTENCE_AVAILABLE).toBe(true);
  });

  it("the inbox filter survives an app relaunch, and clearing it does too", async () => {
    const launch = () => {
      const store = create<RailFilterState>(() => ({ activeBucketFilter: null, activeProjectFilter: null, showFavorites: false }));
      return { store, quit: watchRailFilter(store, deviceStorage()) };
    };
    const first = launch();
    first.store.setState({ activeProjectFilter: "codecast", activeProjectPath: "/src/codecast", showFavorites: true });
    await flushPersistence(); // what backgrounding the app does
    first.quit();

    const second = launch();
    expect(second.store.getState()).toMatchObject({ activeProjectFilter: "codecast", activeProjectPath: "/src/codecast", showFavorites: true });
    second.store.setState({ activeProjectFilter: null, activeProjectPath: null, showFavorites: false });
    await flushPersistence();
    second.quit();

    const third = launch();
    expect(third.store.getState()).toMatchObject({ activeProjectFilter: null, showFavorites: false });
    third.quit();
  });

  it("a conversation the server refused leaves the phone's disk whole, and its neighbour stays", async () => {
    const [gone, kept] = ["k", "j"].map((c) => c.padEnd(32, "0"));
    const rows = () => ({ [gone]: { _id: gone, updated_at: Date.now() }, [kept]: { _id: kept, updated_at: Date.now() } });
    const state: any = { sessions: rows(), conversations: rows() };
    const write = () => writePatchesToIDB(["sessions", "conversations"].map((key) => ({ op: "replace", path: [key], value: {} }) as any), state);
    write();
    for (const id of [gone, kept]) {
      writeConversationMessages(id, [{ _id: `m-${id}`, timestamp: 1 }], {});
      writeConversationUserMessages(id, [{ _id: `u-${id}`, timestamp: 1 }]);
    }
    await flushPersistence();
    expect([...kv.keys()].filter((k) => k.includes(gone))).toHaveLength(4);

    delete state.sessions[gone];
    delete state.conversations[gone];
    write();
    await forgetConversation(gone);
    write();
    await flushPersistence();
    expect([...kv.keys()].filter((k) => k.includes(gone))).toEqual([]);
    expect(await loadConversationMessages(gone)).toBeNull();
    expect((await loadCache())!.sessions).toEqual({ [kept]: expect.objectContaining({ _id: kept }) });
    expect((await loadConversationMessages(kept))?.userMessages).toHaveLength(1);
  });

  it("matches the web persisted-key whitelist", () => {
    expect(isPersistedStoreKey("sessions")).toBe(true);
    expect(isPersistedStoreKey("clientState")).toBe(true);
    expect(isPersistedStoreKey("messages")).toBe(false);
    expect(isPersistedStoreKey("nope")).toBe(false);
  });

  it("loadPaintCacheSync reads only live-list session rows", async () => {
    const a = { _id: "a", title: "Alpha" };
    const b = { _id: "b", title: "Beta" };
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], { sessions: { a, b } });
    writePatchesToIDB([{ op: "replace", path: ["liveInboxIdList"], value: {} } as any], { liveInboxIdList: ["a"] });
    await flushPersistence();
    const paint = loadPaintCacheSync();
    expect(paint).not.toBeNull();
    expect(paint!.sessions).toEqual({ a });
    expect(paint!.liveInboxIdList).toEqual(["a"]);
  });

  it("loadCacheSync returns the same collection map as loadCache", async () => {
    const state = {
      sessions: {
        a: { _id: "a", title: "Alpha" },
        b: { _id: "b", title: "Beta" },
      },
    };
    writePatchesToIDB([{ op: "replace", path: ["sessions", "a"], value: {} } as any], state);
    await flushPersistence();
    const asyncCached = await loadCache();
    const syncCached = loadCacheSync();
    expect(syncCached).not.toBeNull();
    expect(syncCached!.sessions).toEqual(asyncCached!.sessions);
  });

  it("round-trips a collection as an {_id: row} map", async () => {
    const state = {
      sessions: {
        a: { _id: "a", title: "Alpha" },
        b: { _id: "b", title: "Beta" },
      },
    };
    writePatchesToIDB([{ op: "replace", path: ["sessions", "a"], value: {} } as any], state);
    // setItem is async/non-blocking; let the microtask flush.
    await flushPersistence();

    const cached = await loadCache();
    expect(cached).not.toBeNull();
    expect(cached!.sessions).toEqual({
      a: { _id: "a", title: "Alpha" },
      b: { _id: "b", title: "Beta" },
    });
  });

  it("a loaded row shows the value of the field lock held on it (engine F31)", async () => {
    const lock = { type: "field", value: "Mirrored", ts: 1, lock: "L97", mirror: true };
    const state = { sessions: { a: { _id: "a", title: "Alpha" } }, pending: { "sessions:a:title": lock } };
    writePatchesToIDB([{ op: "replace", path: ["sessions", "a"], value: {} } as any, { op: "replace", path: ["pending"], value: {} } as any], state);
    await flushPersistence();
    const cached = await loadCache();
    expect(cached!.sessions.a.title).toBe("Mirrored");
  });

  it("round-trips a meta blob", async () => {
    const state = { clientState: { current_conversation_id: "conv1", tips: { seen: ["x"] } } };
    writePatchesToIDB([{ op: "replace", path: ["clientState", "tips"], value: {} } as any], state);
    await flushPersistence();

    const cached = await loadCache();
    expect(cached!.clientState).toEqual({ current_conversation_id: "conv1", tips: { seen: ["x"] } });
  });

  it("returns null when nothing is stored", async () => {
    expect(await loadCache()).toBeNull();
  });

  it("drops conversation-as-task poison rows at hydration", async () => {
    // Legacy bug: a conversation stored under tasks by the table-blind
    // webGetTaskDetail. It must not hydrate into the store (it renders as a
    // phantom task that 404s when opened) and must not re-enter the shadow.
    const real = { _id: "mh7real", short_id: "ct-100", title: "Real task" };
    const poison = { _id: "jx7conv", short_id: "jx7conv", title: "Some session", message_count: 744 };
    kv.set("col:tasks", JSON.stringify([real, poison]));

    const cached = await loadCache();
    expect(cached!.tasks).toEqual({ mh7real: real });

    // The healed shadow means the next write rewrites the blob without the
    // poison row — disk heals too.
    writePatchesToIDB(
      [{ op: "replace", path: ["tasks", "mh7real"], value: {} } as any],
      { tasks: { mh7real: { ...real, title: "Renamed" } } },
    );
    await flushPersistence();
    expect(kv.has("col:tasks")).toBe(false);
    expect(collectionRows("tasks").map((r) => r._id)).toEqual(["mh7real"]);
  });

  it("skips the rewrite when a sync changed nothing", async () => {
    const a = { _id: "a", title: "Alpha" };
    const state = { sessions: { a } };
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], state);
    await flushPersistence();
    expect(kv.has("col:sessions:a")).toBe(true);

    // Same row reference re-pushed (the live-query churn case). Clear storage and
    // observe the storage key directly — loadCache would re-seed the shadow, so
    // assert on the raw key: if the diff correctly skips, the key is never set.
    kv.clear();
    setItemCalls.length = 0;
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], state);
    await flushPersistence();
    expect(kv.has("col:sessions:a")).toBe(false);
    expect(setItemCalls).toEqual([]);
  });

  it("NEVER clears the cache from a store-shrink — a row missing without an exclude is kept", async () => {
    // Convex-shaped ids: the keep-on-shrink guarantee is for SERVER rows. A
    // non-Convex id is a client-minted stub, and those DO delete (next test).
    // Freshly stamped so hydration retention (tested below) keeps them.
    const a = { _id: "k97aaaaaaaaaaaaaaaaaaaaaaaaaaaa1", title: "Alpha", updated_at: Date.now() };
    const b = { _id: "k97bbbbbbbbbbbbbbbbbbbbbbbbbbbb2", title: "Beta", updated_at: Date.now() };
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], { sessions: { [a._id]: a, [b._id]: b } });
    await flushPersistence();
    expect((await loadCache())!.sessions).toEqual({ [a._id]: a, [b._id]: b });

    // b vanished from the store with NO exclude (an incomplete store / a bug, not
    // a deletion) → it MUST survive on disk so the durable cache is never wiped.
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], { sessions: { [a._id]: a } });
    await flushPersistence();
    expect((await loadCache())!.sessions).toEqual({ [a._id]: a, [b._id]: b });
  });

  it("a row a SNAPSHOT sync dropped leaves disk — or hydration resurrects it every boot", async () => {
    // sessionDecisions syncs as the server's complete set. A decision handed to
    // a teammate drops out of that set; kept on disk it came back at every boot
    // as "pending, asked: you" until the next push pruned memory again.
    const a = { _id: "k97aaaaaaaaaaaaaaaaaaaaaaaaaaaa1", status: "pending" };
    const b = { _id: "k97bbbbbbbbbbbbbbbbbbbbbbbbbbbb2", status: "pending" };
    writePatchesToIDB([{ op: "replace", path: ["sessionDecisions"], value: {} } as any], { sessionDecisions: { [a._id]: a, [b._id]: b } });
    await flushPersistence();
    expect((await loadCache())!.sessionDecisions).toEqual({ [a._id]: a, [b._id]: b });

    noteSnapshotSync("sessionDecisions", [a._id], [b._id]);
    writePatchesToIDB([{ op: "replace", path: ["sessionDecisions"], value: {} } as any], { sessionDecisions: { [a._id]: a } });
    await flushPersistence();
    expect((await loadCache())!.sessionDecisions).toEqual({ [a._id]: a });
  });

  it("a client-minted stub DOES delete on removal — supersede must reach disk", async () => {
    // The chat-transcript twin bug: the altKey supersede removed the stub from
    // the store, this engine kept it on disk, and the next boot resurrected it
    // beside its server twin — every message you sent rendered twice.
    const server = { _id: "k97cccccccccccccccccccccccccccc3", client_id: "chatmsgstub-x1", content: "hi", updated_at: Date.now() };
    const stub = { _id: "chatmsgstub-x1", client_id: "chatmsgstub-x1", content: "hi" };
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], { sessions: { [stub._id]: stub, [server._id]: server } });
    await flushPersistence();
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], { sessions: { [server._id]: server } });
    await flushPersistence();
    expect((await loadCache())!.sessions).toEqual({ [server._id]: server });
  });

  it("removes a row ONLY when it was explicitly excluded (kill/archive)", async () => {
    const a = { _id: "a", title: "Alpha" };
    const b = { _id: "b", title: "Beta" };
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], { sessions: { a, b } });
    await flushPersistence();

    // b is intentionally removed: gone from the store AND carrying a pending
    // exclude → drop it from disk too.
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], {
      sessions: { a },
      pending: { "sessions:b": { type: "exclude" } },
    });
    await flushPersistence();
    expect((await loadCache())!.sessions).toEqual({ a });
  });

  it("no-ops writes while hydrating", async () => {
    setHydrating(true);
    writePatchesToIDB([{ op: "replace", path: ["sessions", "a"], value: {} } as any], {
      sessions: { a: { _id: "a" } },
    });
    await flushPersistence();
    expect(await loadCache()).toBeNull();
  });

  it("prunes sessions beyond the TTL and cap at load — and the prune reaches disk", async () => {
    // The web engine sheds months of on-disk accumulation at boot
    // (cacheRetention.ts); the native engine now applies the same policy.
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const cid = (n: number) => `k${String(n).padStart(31, "0")}`;
    const fresh = { _id: cid(1), updated_at: now - 5 * DAY };
    const stale = { _id: cid(2), updated_at: now - 45 * DAY };
    const pinnedStale = { _id: cid(3), updated_at: now - 45 * DAY, is_pinned: true };
    const liveStale = { _id: cid(4), updated_at: now - 45 * DAY };
    const focusedStale = { _id: cid(5), updated_at: now - 45 * DAY };
    kv.set("col:sessions", JSON.stringify([fresh, stale, pinnedStale, liveStale, focusedStale]));
    kv.set("meta:liveInboxIdList", JSON.stringify([cid(4)]));
    kv.set("meta:lastFocusedConversationId", JSON.stringify(cid(5)));

    const cached = await loadCache();
    expect(Object.keys(cached!.sessions).sort()).toEqual([cid(1), cid(3), cid(4), cid(5)].sort());
    // The pruned rows were persisted back as per-row keys — the stale row is
    // gone from disk too, and the leftover whole-table blob is dropped.
    await flushPersistence();
    expect(kv.has("col:sessions")).toBe(false);
    expect(collectionRows("sessions").map((r) => r._id).sort()).toEqual(
      [cid(1), cid(3), cid(4), cid(5)].sort(),
    );
  });

  it("caps windowed sessions at the newest MAX_CACHED_SESSIONS on load", async () => {
    const now = Date.now();
    const cid = (n: number) => `k${String(n).padStart(31, "0")}`;
    const rows = [];
    for (let i = 0; i < 1300; i++) rows.push({ _id: cid(i), updated_at: now - i * 1000 });
    kv.set("col:sessions", JSON.stringify(rows));

    const cached = await loadCache();
    const ids = Object.keys(cached!.sessions);
    expect(ids.length).toBe(1200);
    expect(ids).toContain(cid(0)); // newest survives
    expect(ids).not.toContain(cid(1299)); // oldest of the windowed set dropped
  });

  it("writes only the changed row, not the whole collection (heartbeat must not stringify the table)", async () => {
    // The tap-freeze: overlay last_heartbeat on one live session used to
    // JSON.stringify every cached session (~4.5 MB) on the JS thread.
    const sessions: Record<string, { _id: string; title: string; last_heartbeat: number }> = {};
    for (let i = 0; i < 80; i++) {
      const id = `k${String(i).padStart(31, "0")}`;
      sessions[id] = { _id: id, title: `S${i}`, last_heartbeat: 1 };
    }
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], { sessions });
    await flushPersistence();
    expect(kv.has("col:sessions")).toBe(false);
    expect(collectionRows("sessions")).toHaveLength(80);

    const touched = `k${String(0).padStart(31, "0")}`;
    const next = {
      ...sessions,
      [touched]: { ...sessions[touched], last_heartbeat: 2 },
    };
    setItemCalls.length = 0;
    writePatchesToIDB([{ op: "replace", path: ["sessions", touched], value: {} } as any], { sessions: next });
    await flushPersistence();

    expect(setItemCalls).toEqual([`col:sessions:${touched}`]);
    const written = JSON.parse(kv.get(`col:sessions:${touched}`)!);
    expect(written).toEqual({ _id: touched, title: "S0", last_heartbeat: 2 });
    // The rest of the table is untouched — a whole-blob rewrite would have
    // setItem'd every row (or one giant array).
    expect(JSON.parse(kv.get(`col:sessions:${`k${String(1).padStart(31, "0")}`}`)!).last_heartbeat).toBe(1);
  });

  it("hydrates a leftover whole-table blob and splits it into per-row keys", async () => {
    const a = { _id: "a", title: "Alpha" };
    const b = { _id: "b", title: "Beta" };
    kv.set("col:sessions", JSON.stringify([a, b]));

    const cached = await loadCache();
    expect(cached!.sessions).toEqual({ a, b });

    await flushPersistence();
    expect(kv.has("col:sessions")).toBe(false);
    expect(JSON.parse(kv.get("col:sessions:a")!)).toEqual(a);
    expect(JSON.parse(kv.get("col:sessions:b")!)).toEqual(b);
  });

  it("prunes the conversations meta blob with the same retention policy", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const cid = (n: number) => `k${String(n).padStart(31, "0")}`;
    kv.set("meta:conversations", JSON.stringify({
      [cid(1)]: { _id: cid(1), updated_at: now - 5 * DAY },
      [cid(2)]: { _id: cid(2), updated_at: now - 45 * DAY },
    }));

    const cached = await loadCache();
    expect(Object.keys(cached!.conversations)).toEqual([cid(1)]);
    await flushPersistence();
    expect(kv.has("meta:conversations")).toBe(false);
    expect(JSON.parse(kv.get(`meta:conversations:${cid(1)}`)!)._id).toBe(cid(1));
    expect(kv.has(`meta:conversations:${cid(2)}`)).toBe(false);
  });

  it("keeps the row of an old conversation this phone opened lately", async () => {
    const cid = (n: number) => `k${String(n).padStart(31, "0")}`;
    const old = Date.now() - 42 * 24 * 60 * 60 * 1000;
    for (const n of [1, 2]) kv.set(`meta:conversations:${cid(n)}`, JSON.stringify({ _id: cid(n), updated_at: old }));
    kv.set("meta:recentVisits", JSON.stringify([{ kind: "session", key: cid(1), ts: Date.now() }]));
    const cached = await loadCache();
    expect(Object.keys(cached!.conversations)).toEqual([cid(1)]);
  });

  it("writes only the changed conversation row, not the whole conversations map", async () => {
    // New-session send freeze: beginOptimisticSession patched conversations
    // and JSON.stringified every cached conversation on the JS thread.
    const conversations: Record<string, { _id: string; title: string }> = {};
    for (let i = 0; i < 80; i++) {
      const id = `k${String(i).padStart(31, "0")}`;
      conversations[id] = { _id: id, title: `C${i}` };
    }
    writePatchesToIDB([{ op: "replace", path: ["conversations"], value: {} } as any], { conversations });
    await flushPersistence();
    expect(kv.has("meta:conversations")).toBe(false);

    const touched = `k${String(0).padStart(31, "0")}`;
    const next = {
      ...conversations,
      [touched]: { _id: touched, title: "New session" },
    };
    setItemCalls.length = 0;
    writePatchesToIDB([{ op: "replace", path: ["conversations", touched], value: {} } as any], { conversations: next });
    await flushPersistence();
    expect(setItemCalls).toEqual([`meta:conversations:${touched}`]);
    expect(JSON.parse(kv.get(`meta:conversations:${touched}`)!).title).toBe("New session");
  });

  it("a pending-input flush does not rescan every KV key once per key", async () => {
    // After per-row persistence the KV store holds thousands of keys. The
    // journal used to call getAllKeysSync once per key (length + key(i)),
    // which froze send on a new session.
    for (let i = 0; i < 400; i++) kv.set(`col:sessions:k${i}`, "{}");
    getAllKeysSyncCalls = 0;
    persistPendingMessageChanges(
      {},
      { c: [{ _id: "m1", _clientId: "m1", role: "user", content: "hi", timestamp: 1 }] },
      "owner",
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(getAllKeysSyncCalls).toBeLessThan(5);
  });

  it("drops expired exclude tombstones at load, keeps recent ones and stamps legacy ones", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    kv.set("meta:pending", JSON.stringify({
      "sessions:old": { type: "exclude", ts: now - 45 * DAY },
      "sessions:new": { type: "exclude", ts: now - 5 * DAY },
      "sessions:legacy": { type: "exclude" },
      "sessions:edit:title": { type: "field", value: "x", ts: now - 400 * DAY },
    }));

    const cached = await loadCache();
    expect(Object.keys(cached!.pending).sort()).toEqual(
      ["sessions:new", "sessions:legacy", "sessions:edit:title"].sort(),
    );
    expect(cached!.pending["sessions:legacy"].ts).toBeGreaterThan(0);
  });

  it("loads the outbox sorted ascending by ts regardless of enqueue order", async () => {
    // Fire concurrently (no awaits between) to exercise the serialized
    // read-modify-write — every entry must survive, then sort by ts on load.
    enqueueDispatch({ id: "3", action: "x", args: {}, patches: {}, result: null, ts: 300 });
    enqueueDispatch({ id: "1", action: "x", args: {}, patches: {}, result: null, ts: 100 });
    enqueueDispatch({ id: "2", action: "x", args: {}, patches: {}, result: null, ts: 200 });

    const outbox = await loadOutbox();
    expect(outbox.map((e) => e.id)).toEqual(["1", "2", "3"]);
  });

  it("keeps the split feeder's rows with their hashes, and drops the ones that left", async () => {
    persistSplitRows("conversations:listInboxSessions", [
      { id: "a", hash: "h1", row: { _id: "a", title: "one\ntwo" } },
      { id: "b", hash: "h2", row: { _id: "b" } },
    ], []);
    await flushPersistence();
    expect(await loadSplitRows("conversations:listInboxSessions")).toEqual([
      { id: "a", hash: "h1", row: { _id: "a", title: "one\ntwo" } },
      { id: "b", hash: "h2", row: { _id: "b" } },
    ]);
    expect(await loadSplitRows("conversations:sessionsLiveness")).toEqual([]);
    persistSplitRows("conversations:listInboxSessions", [], ["a"]);
    await flushPersistence();
    expect((await loadSplitRows("conversations:listInboxSessions")).map((r) => r.id)).toEqual(["b"]);
  });
});

// A shared phone: account A used the app, then B signs in. Nothing of A's on
// disk may reach B's store, and sign-out leaves nothing of A's behind.
describe("idbCache.native cache ownership", () => {
  const signedInAs = (principal: string | null) =>
    setCachePrincipalSource(() => principal
      ? { principal, tokenState: "named" }
      : { principal: null, tokenState: "absent" });

  async function writeCacheFor(owner: string) {
    setCachePrincipalSource(null);
    writePatchesToIDB([{ op: "replace", path: ["currentUser"], value: {} } as any], { currentUser: { _id: owner } });
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: {} } as any], { sessions: { s1: { _id: "s1", title: `${owner}'s session` } } });
    writePatchesToIDB([{ op: "replace", path: ["liveInboxIdList"], value: {} } as any], { liveInboxIdList: ["s1"] });
    writeConversationMessages("c1", [{ _id: "m1", content: `${owner}'s message`, timestamp: 1 }], undefined);
    await flushPersistence();
    _resetPersistedShadow();
  }

  const ownedKeys = () => [...kv.keys()].filter((k) => !k.startsWith("catchup:"));

  beforeEach(() => {
    _resetSnapshotLedger();
    kv.clear();
    _resetPersistedShadow();
    setHydrating(false);
    // A key another mobile module keeps in the same kv database.
    kv.set("catchup:watermark", "{}");
  });

  afterEach(async () => {
    await purgeLocalCache().catch(() => {});
    setCachePrincipalSource(null);
  });

  it("serves the cache to the account that owns it", async () => {
    await writeCacheFor("userA");
    signedInAs("userA");
    expect(loadPaintCacheSync()?.sessions).toEqual({ s1: { _id: "s1", title: "userA's session" } });
    expect((await loadCache())?.sessions?.s1?.title).toBe("userA's session");
    expect((await loadConversationMessages("c1"))?.messages?.[0]?.content).toBe("userA's message");
  });

  it("serves device settings to their owner, never to another account", async () => {
    await writeCacheFor("userA");
    deviceStorage()!.setItem("setting", "A's");
    await flushPersistence();
    signedInAs("userA");
    expect(deviceStorage()!.getItem("setting")).toBe("A's");
    signedInAs("userB");
    expect(deviceStorage()!.getItem("setting")).toBeNull();
    await purgeLocalCache(); // joins the purge that read started
    expect(ownedKeys()).toEqual([]);
  });

  it("never serves another account's cache, and deletes it", async () => {
    await writeCacheFor("userA");
    signedInAs("userB");
    expect(loadPaintCacheSync()).toBeNull();
    expect(loadCacheSync()).toBeNull();
    expect(await loadCache()).toBeNull();
    expect(await loadConversationMessages("c1")).toBeNull();
    expect(ownedKeys()).toEqual([]);
    expect(kv.get("catchup:watermark")).toBe("{}");
  });

  // Launched with the sign-in gone and no sign-out behind it: the cache goes,
  // and what its owner typed waits for them alone (ct-122568).
  it("with nobody signed in, keeps only what the owner typed, and only for them", async () => {
    const launchSignedOut = async () => {
      kv.clear();
      await writeCacheFor("userA");
      writePatchesToIDB([{ op: "replace", path: ["drafts"], value: {} } as any], { drafts: { c: { draft_message: "half a thought" } } });
      kv.set("col:sessions:c", JSON.stringify({ _id: "c", title: "not started" }));
      await flushPersistence();
      persistPendingMessageChanges({}, { c: [{ _id: "p1", _clientId: "p1", role: "user", content: "A typed", timestamp: 2 }] }, "userA");
      signedInAs(null);
      expect(loadPaintCacheSync()).toBeNull();
      expect(await loadCache()).toBeNull();
      expect(ownedKeys().sort()).toEqual(["col:sessions:c", "meta:currentUser", "meta:drafts", "pendingInput:v1:userA:p1"]);
    };
    await launchSignedOut();
    signedInAs("userA");
    const back = await loadCache();
    expect(back?.drafts).toEqual({ c: { draft_message: "half a thought" } });
    expect(back?.pendingMessages?.c?.map((m: any) => m.content)).toEqual(["A typed"]);

    await launchSignedOut();
    signedInAs("userB");
    expect(await loadCache()).toBeNull();
    expect(ownedKeys()).toEqual([]);
  });

  it("keeps the cache but serves nothing while the token cannot be read", async () => {
    await writeCacheFor("userA");
    setCachePrincipalSource(() => { throw new Error("keychain locked"); });
    expect(loadPaintCacheSync()).toBeNull();
    expect(await loadCache()).toBeNull();
    expect(kv.has("meta:currentUser")).toBe(true);
    expect(kv.has("col:sessions:s1")).toBe(true);
  });

  it("keeps the signed-in account's own pending input through a purge of another's cache", async () => {
    await writeCacheFor("userA");
    persistPendingMessageChanges({}, { c: [{ _id: "p1", _clientId: "p1", role: "user", content: "B typed", timestamp: 2 }] }, "userB");
    persistPendingMessageChanges({}, { c: [{ _id: "p2", _clientId: "p2", role: "user", content: "A typed", timestamp: 3 }] }, "userA");
    signedInAs("userB");
    const loaded = await loadCache();
    expect(loaded?.sessions).toBeUndefined();
    expect(loaded?.pendingMessages?.c?.map((m: any) => m.content)).toEqual(["B typed"]);
    expect(ownedKeys().every((k) => k.startsWith("pendingInput:v1:userB:"))).toBe(true);
  });

  // ct-112959: a send before the user row loads is keyed by the token's
  // account; with no account it stays in memory and nothing is written.
  it("keys a send made before the user row loads by the signed-in account", async () => {
    signedInAs("userB");
    expect(() => persistPendingMessageChanges({}, { c: [{ _id: "p3", _clientId: "p3", role: "user", content: "early", timestamp: 4 }] })).not.toThrow();
    expect((await loadCache())?.pendingMessages?.c?.map((m: any) => m.content)).toEqual(["early"]);
    expect(ownedKeys().filter((k) => k.startsWith("pendingInput:v1:"))).toEqual(["pendingInput:v1:userB:p3"]);
  });

  it("writes a send made with no account signed in under no one", async () => {
    signedInAs(null);
    expect(() => persistPendingMessageChanges({}, { c: [{ _id: "p4", _clientId: "p4", role: "user", content: "anon", timestamp: 5 }] })).not.toThrow();
    await Promise.resolve();
    expect(ownedKeys()).toEqual([]);
  });

  it("sign-out purge removes every key the cache wrote and nothing else", async () => {
    await writeCacheFor("userA");
    persistPendingMessageChanges({}, { c: [{ _id: "p2", _clientId: "p2", role: "user", content: "A typed", timestamp: 3 }] }, "userA");
    enqueueDispatch({ id: "d1", action: "x", args: {}, patches: [], result: null, ts: 1 });
    await purgeLocalCache();
    expect(ownedKeys()).toEqual([]);
    expect(kv.get("catchup:watermark")).toBe("{}");
  });

  it("updateDispatch rewrites a parked row and leaves a removed one removed (engine F26)", async () => {
    enqueueDispatch({ id: "u1", action: "x", args: {}, patches: { t: { r: { a: 1, b: 2 } } }, result: null, ts: 1 });
    enqueueDispatch({ id: "u2", action: "x", args: {}, patches: { t: { r: { a: 1 } } }, result: null, ts: 2 });
    await updateDispatch("u1", (e) => ({ ...e, patches: { t: { r: { b: 2 } } } }));
    removeDispatch("u2");
    await updateDispatch("u2", (e) => e);
    const outbox = await loadOutbox();
    expect(outbox.map((e) => [e.id, e.patches])).toEqual([["u1", { t: { r: { b: 2 } } }]]);
  });
});
