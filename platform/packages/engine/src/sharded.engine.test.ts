import { beforeEach, describe, expect, it } from "bun:test";
import Dexie from "dexie";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { action, mutativeMiddleware, sync } from "./middleware";
import { createSyncEngine } from "./syncEngine";
import { _resetUndoStacks, performRedo, performUndo, setUndoNotifier } from "./undoStack";
import { createIdbCache } from "./idbCache";
import { createKVCache, type KVStore } from "./kvCache";
import { createPersistence } from "./persistence";
import { deriveRegistryMaps } from "./registry";
import {
  SHARD_PENDING_KEY,
  deleteRow,
  emptySharded,
  shardPos,
  flatRows,
  forEachLock,
  isSharded,
  leavesOf,
  rowOf,
  setLock,
  setRow,
  shardShapeSignature,
} from "./shards";
import { createReplicationFollower, createReplicationHost, type ReplicationChannel } from "./replicationRuntime";
import type { ReplicationMessage, ReplicationUpdate } from "./replication";
import type { OutboxEntry, PlatformConfig } from "./types";

// The same scenario on the same registry, once with `items` flat and once
// with it registered large. Everything a peer of the store can observe must
// match: rows, locks, dispatch payloads, the tee, undo, what reaches disk and
// what comes back after a reload.

(Dexie as any).dependencies.indexedDB = new IDBFactory();
(Dexie as any).dependencies.IDBKeyRange = IDBKeyRange;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(2);
  }
}

const label = (text: string) => () => text;

function config(large: boolean, dbName = "sharded-diff"): PlatformConfig {
  return {
    dbName,
    dbVersion: 1,
    registry: {
      items: {
        persistence: { kind: "collection", key: "items" },
        localFirst: true,
        dispatchTable: { table: "item_rows", kind: "collection" },
        unprotectedFields: ["rev"],
        ...(large ? { large: true } : {}),
      },
      notes: {
        persistence: { kind: "collection", key: "notes" },
        localFirst: true,
        dispatchTable: { table: "notes", kind: "collection" },
      },
      pending: { persistence: { kind: "meta", key: "pending" } },
    },
    syncRegistry: { items: { isDelta: true } },
    hideAckFields: new Set(["hidden_at"]),
    undo: {
      replayAction: "applyUndoPatches",
      stampFields: new Set(["updated_at"]),
      specs: {
        rename: { label: (ctx) => `Renamed ${ctx.args[0]}` },
        bulk: { label: label("Bulk") },
        create: { label: label("Created") },
        remove: { label: label("Removed") },
      },
    },
  };
}

const id = (i: number) => `${"a".repeat(28)}${String(i).padStart(4, "0")}`;

function makeStore(large: boolean, opts?: { dbName?: string; persist?: (patches: any[], state: any) => void }) {
  const cfg = config(large, opts?.dbName);
  const engine = createSyncEngine(cfg);
  let state: any;
  const set = (next: any, replace?: boolean) => {
    state = replace ? next : { ...state, ...(typeof next === "function" ? next(state) : next) };
  };
  const get = () => state;
  const api: any = { setState: (partial: any, replace?: boolean) => set(partial, replace) };
  const wrapped = mutativeMiddleware(
    () => ({
      items: {} as Record<string, any>,
      notes: {} as Record<string, any>,
      pending: {} as Record<string, any>,
      applyUndoPatches: action(function () {}),
      create: action(function (this: any, rid: string, fields: Record<string, any>) {
        setRow(this.items, rid, { _id: rid, ...fields });
      }),
      rename: action(function (this: any, rid: string, title: string) {
        rowOf(this.items, rid).title = title;
      }),
      bulk: action(function (this: any, rids: string[], v: number) {
        for (const rid of rids) rowOf(this.items, rid).v = v;
      }),
      hide: action(function (this: any, rid: string) {
        rowOf(this.items, rid).hidden_at = 77;
        rowOf(this.items, rid).title = "hidden";
      }),
      remove: action(function (this: any, rid: string) {
        deleteRow(this.items, rid);
      }),
      handLock: action(function (this: any, rid: string) {
        rowOf(this.items, rid).note = "hand";
        if (isSharded(this.items)) setLock(this, "items", rid, `items:${rid}:note`, { type: "field", value: "hand", ts: 1 });
        else this.pending[`items:${rid}:note`] = { type: "field", value: "hand", ts: 1 };
      }),
      flatLock: action(function (this: any, rid: string) {
        rowOf(this.items, rid).flag = 1;
        this.pending[`items:${rid}:flag`] = { type: "field", value: 1, ts: 1 };
        this.pending[`items:${rid}:ghost`] = { type: "field", value: "g", ts: 1 };
      }),
      note: action(function (this: any, nid: string, text: string) {
        this.notes[nid] = { _id: nid, text };
      }),
      push: sync(function (this: any, rows: any[], o?: any) {
        engine.syncTable(this, "items", rows, o);
      }),
      record: sync(function (this: any, rid: string, row: any) {
        engine.syncRecord(this, "items", rid, row);
      }),
      overlay: sync(function (this: any, map: Record<string, any>) {
        engine.syncOverlay(this, "items", map);
      }),
      reset: sync(function (this: any) {
        this.items = {};
      }),
    }),
    cfg,
    { retryDelays: [], storageWatchdogMs: 50_000, lockManager: null },
  )(set, get, api);
  state = wrapped;

  const outbox = new Map<string, OutboxEntry>();
  wrapped._setOutbox(
    async (entry: OutboxEntry) => { outbox.set(entry.id, entry); },
    async (oid: string) => { outbox.delete(oid); },
    async () => [...outbox.values()].sort((a, b) => a.ts - b.ts),
  );
  const tee: any[][] = [];
  wrapped._setActionTee((_name: string, patches: any[]) => { tee.push(patches); });
  const idbWrites: any[][] = [];
  wrapped._setIDBWrite((patches: any[], s: any) => {
    idbWrites.push(patches);
    opts?.persist?.(patches, s);
  });
  const dispatched: Array<{ action: string; args: any; patches: any }> = [];
  let refuse: Set<string> = new Set();
  wrapped._setDispatch(async (a: string, args: any, patches: any) => {
    dispatched.push({ action: a, args, patches });
    if (refuse.has(a)) throw new Error("Uncaught Error: refused");
    return {};
  });
  return {
    get state() { return state; },
    wrapped,
    dispatched,
    tee,
    idbWrites,
    outbox,
    refuse(names: string[]) { refuse = new Set(names); },
  };
}

type Store = ReturnType<typeof makeStore>;

// What a store shows: its rows and its locks, shape-free. Lock ids and
// stamps differ run to run; type, value and what a lock saw do not.
function view(s: Store) {
  const locks: Record<string, any> = {};
  const add = (k: string, e: any) => {
    const clocked = k.endsWith(":updated_at") && typeof e.value === "number" && e.value > 1e12;
    locks[k] = { type: e.type, value: clocked ? "now" : e.value, hideAck: e.hideAck, seen: e.seen, pruned: e.pruned };
  };
  forEachLock(s.state, "items", add);
  forEachLock(s.state, "notes", add);
  return unclock({ items: flatRows(s.state.items), notes: s.state.notes, locks });
}

// Undo restamps stamp fields with the clock; the two runs differ by milliseconds.
const unclock = (v: any): any => JSON.parse(JSON.stringify(v ?? null), (k, x) => (k === "updated_at" && typeof x === "number" && x > 1e12 ? "now" : x));

const canon = (patches: any[]) =>
  patches
    .filter((p) => p.path[0] !== "pending" && p.path[0] !== SHARD_PENDING_KEY)
    .map((p) => JSON.stringify(unclock([p.op, p.path, p.value])))
    .sort();

async function scenario(s: Store): Promise<any[]> {
  const trace: any[] = [];
  const snap = (step: string) => trace.push({ step, ...view(s) });
  const w = s.wrapped;

  for (let i = 0; i < 40; i++) w.create(id(i), { title: `t${i}`, v: 0, updated_at: 1 });
  snap("created");
  w.push(Array.from({ length: 40 }, (_, i) => ({ _id: id(i), title: `t${i}`, v: 0, updated_at: 1 })));
  snap("echoed creates");
  w.rename(id(1), "one");
  w.bulk([id(2), id(3), id(4), id(5)], 9);
  w.hide(id(6));
  snap("edited");
  w.push([{ _id: id(1), title: "stale", v: 0, updated_at: 2 }, { _id: id(2), title: "t2", v: 0, updated_at: 2 }]);
  snap("stale push held");
  w.push([{ _id: id(1), title: "one", v: 0, updated_at: 3 }, { _id: id(2), title: "t2", v: 9, updated_at: 3 }, { _id: id(6), title: "hidden", hidden_at: 77, v: 0, updated_at: 3 }]);
  snap("echo retired");
  w.remove(id(7));
  w.remove(id(8));
  w.push([{ _id: id(7), title: "t7", v: 0, updated_at: 4 }]);
  snap("removed stays out");
  performUndo();
  snap("undo remove");
  performUndo();
  snap("undo remove 2");
  performRedo();
  snap("redo remove");
  performUndo();
  performUndo();
  snap("undo hide-less: bulk undone");
  performRedo();
  snap("redo bulk");
  w.handLock(id(9));
  snap("hand lock");
  s.refuse(["rename"]);
  w.rename(id(10), "refused");
  snap("refused painted");
  await waitFor(() => rowOf(s.state.items, id(10))?.title === "t10");
  snap("refused rolled back");
  s.refuse([]);
  w.record(id(11), { _id: id(11), title: "rec", v: 0, updated_at: 5 });
  w.record(id(8), { _id: id(8), title: "excluded?", v: 0 });
  w.overlay({ [id(12)]: { v: 42 }, missing: { v: 1 } });
  snap("record + overlay");
  w.note("n1", "a note");
  snap("flat neighbour");
  w.push(Array.from({ length: 20 }, (_, i) => ({ _id: id(i), title: `p${i}`, v: 1, updated_at: 9 })), { isDelta: false });
  snap("snapshot push");
  w.push([{ _id: id(3), title: "p3", v: 2, updated_at: 10 }], { isDelta: true, pruneAbsentScope: (r: any) => r._id <= id(5) });
  snap("scoped prune");
  w.reset();
  snap("reset to empty");
  for (let i = 100; i < 110; i++) w.create(id(i), { title: `n${i}`, v: 0 });
  snap("created after reset");
  await sleep(5);
  return trace;
}

beforeEach(() => {
  _resetUndoStacks();
  setUndoNotifier({ notify: () => {}, notifyWithUndo: () => {} });
});

async function run(large: boolean, opts?: Parameters<typeof makeStore>[1]) {
  _resetUndoStacks();
  const s = makeStore(large, opts);
  const trace = await scenario(s);
  return { s, trace };
}

describe("a large key behaves exactly like a flat one", () => {
  it("rows and locks after every step", async () => {
    const flat = await run(false);
    const large = await run(true);
    for (let i = 0; i < flat.trace.length; i++) {
      expect({ step: large.trace[i].step, ...large.trace[i] }).toEqual({ step: flat.trace[i].step, ...flat.trace[i] });
    }
    expect(isSharded(large.s.state.items)).toBe(true);
    expect(isSharded(flat.s.state.items)).toBe(false);
  });

  it("the same dispatches, outbox rows and tee patches", async () => {
    const flat = await run(false);
    const large = await run(true);
    expect(unclock(large.s.dispatched)).toEqual(unclock(flat.s.dispatched));
    expect(large.s.tee.map(canon)).toEqual(flat.s.tee.map(canon));
    for (const writes of large.s.idbWrites) {
      for (const p of writes) {
        // No physical path ever leaves the draft.
        if (p.path[0] === "items" && p.path.length > 1) expect(String(p.path[1]).startsWith("§")).toBe(false);
      }
    }
  });

  it("every flat lock of a large key lives in shardPending, never in pending", async () => {
    const large = await run(true);
    expect(Object.keys(large.s.state.pending).filter((k) => k.startsWith("items:"))).toEqual([]);
    let n = 0;
    for (const leaf of leavesOf(large.s.state[SHARD_PENDING_KEY].items)) n += Object.keys(leaf).length;
    expect(n).toBeGreaterThan(0);
  });
});

describe("persistence", () => {
  async function persisted(large: boolean, dbName: string) {
    const cfg = config(large, dbName);
    const cache = createIdbCache(cfg);
    const { s, trace } = await run(large, { dbName, persist: (p, st) => { cache.writePatchesToIDB(p, st); cache.flushMeta?.(); } });
    cache.flushMeta?.();
    await sleep(50);
    const rows = await (cache.db as any).items.toArray();
    const loaded = await cache.loadCache();
    return { s, trace, rows, loaded, cache };
  }

  it("IndexedDB holds one row per id and reloads to the same store", async () => {
    const flat = await persisted(false, "idb-flat");
    const large = await persisted(true, "idb-large");
    const byId = (rows: any[]) => Object.fromEntries(rows.map((r) => [r._id, r]));
    expect(byId(large.rows)).toEqual(byId(flat.rows));
    expect(isSharded(large.loaded!.items)).toBe(true);
    expect(flatRows(large.loaded!.items)).toEqual(flat.loaded!.items);
    const locksOf = (loaded: any) => {
      const out: Record<string, any> = {};
      for (const [k, e] of Object.entries(loaded.pending ?? {})) if (k.startsWith("items:")) out[k] = (e as any).type;
      for (const leaf of leavesOf(loaded[SHARD_PENDING_KEY]?.items)) for (const [k, e] of Object.entries(leaf)) out[k] = (e as any).type;
      return out;
    };
    expect(locksOf(large.loaded)).toEqual(locksOf(flat.loaded));
  });

  it("moves flat locks of a newly large key into shardPending on load, once", async () => {
    const dbName = "idb-adopt";
    const before = createIdbCache(config(false, dbName));
    const state = {
      items: { [id(1)]: { _id: id(1), title: "x" } },
      notes: {},
      pending: { [`items:${id(1)}:title`]: { type: "field", value: "x", ts: Date.now() }, [`notes:n:text`]: { type: "field", value: "y", ts: Date.now() } },
    };
    before.writePatchesToIDB([{ op: "replace", path: ["items"], value: state.items }, { op: "replace", path: ["pending"], value: state.pending }], state);
    before.flushMeta?.();
    await sleep(30);
    before.db.close();
    const after = createIdbCache(config(true, dbName));
    const loaded = (await after.loadCache())!;
    expect(Object.keys(loaded.pending)).toEqual(["notes:n:text"]);
    let lock: any;
    for (const leaf of leavesOf(loaded[SHARD_PENDING_KEY].items)) lock ??= leaf[`items:${id(1)}:title`];
    expect(lock).toMatchObject({ type: "field", value: "x" });
    await sleep(30);
    after.db.close();
    const again = (await createIdbCache(config(true, dbName)).loadCache())!;
    expect(Object.keys(again.pending)).toEqual(["notes:n:text"]);
    let count = 0;
    for (const leaf of leavesOf(again[SHARD_PENDING_KEY].items)) count += Object.keys(leaf).length;
    expect(count).toBe(1);
  });

  it("locks of a key that is no longer large go back to the flat map on load", async () => {
    const dbName = "idb-unadopt";
    const seed = createIdbCache(config(true, dbName));
    const s = makeStore(true, { dbName, persist: (p, st) => { seed.writePatchesToIDB(p, st); seed.flushMeta?.(); } });
    for (let i = 0; i < 5; i++) s.wrapped.create(id(i), { title: `t${i}` });
    await sleep(30);
    seed.db.close();
    const flat = createIdbCache(config(false, dbName));
    const loaded = (await flat.loadCache())!;
    expect(Object.keys(loaded.pending).filter((k) => k.startsWith("items:")).sort()).toEqual(Array.from({ length: 5 }, (_, i) => `items:${id(i)}`).sort());
    expect(loaded[SHARD_PENDING_KEY]).toBeUndefined();
    expect(isSharded(loaded.items)).toBe(false);
    await sleep(30);
    const rows = await (flat.db as any).meta.toArray();
    expect(rows.filter((r: any) => r.key.startsWith(SHARD_PENDING_KEY))).toHaveLength(0);
    expect(Object.keys(rows.find((r: any) => r.key === "pending").value).filter((k: string) => k.startsWith("items:"))).toHaveLength(5);
  });

  it("lock rows alone (no rows, no flat blob) still come back when the key is no longer large", async () => {
    const dbName = "idb-locks-only";
    const lockKey = `items:${id(1)}:title`;
    const entry = { type: "field", value: "local", ts: Date.now(), lock: "l1" };
    const shardPending: any = { items: emptySharded() };
    const [s, b] = shardPos(id(1));
    shardPending.items[s][b] = { [lockKey]: entry };
    const large = createIdbCache(config(true, dbName));
    large.writePatchesToIDB([{ op: "replace", path: [SHARD_PENDING_KEY, "items", s, b, lockKey], value: entry } as any], { [SHARD_PENDING_KEY]: shardPending });
    large.flushMeta?.();
    await sleep(30);
    large.db.close();
    const flat = createIdbCache(config(false, dbName));
    const loaded = await flat.loadCache();
    expect(loaded?.pending?.[lockKey]).toEqual(entry);
    await sleep(30);
    const rows = await (flat.db as any).meta.toArray();
    expect(rows.filter((r: any) => r.key.startsWith(SHARD_PENDING_KEY))).toEqual([]);
  });

  it("an expired tombstone in a lock bucket leaves disk at load", async () => {
    const dbName = "idb-expire";
    const old = Date.now() - 365 * 24 * 3600 * 1000;
    const shardPending: any = { items: emptySharded() };
    const [s, b] = shardPos(id(2));
    shardPending.items[s][b] = { [`items:${id(2)}`]: { type: "exclude", ts: old } };
    const c1 = createIdbCache(config(true, dbName));
    c1.writePatchesToIDB([{ op: "replace", path: [SHARD_PENDING_KEY, "items"], value: shardPending.items } as any], { [SHARD_PENDING_KEY]: shardPending });
    c1.flushMeta?.();
    await sleep(30);
    c1.db.close();
    const c2 = createIdbCache(config(true, dbName));
    await c2.loadCache();
    await sleep(30);
    const rows = await (c2.db as any).meta.toArray();
    expect(rows.filter((r: any) => r.key.startsWith(SHARD_PENDING_KEY))).toEqual([]);
  });

  it("hydration unions the cache under live rows and locks", async () => {
    const dbName = "idb-hydrate";
    const cfg = config(true, dbName);
    const seed = createIdbCache(cfg);
    const s0 = makeStore(true, { dbName, persist: (p, st) => { seed.writePatchesToIDB(p, st); seed.flushMeta?.(); } });
    for (let i = 0; i < 30; i++) s0.wrapped.create(id(i), { title: `c${i}` });
    await sleep(50);
    seed.db.close();
    _resetUndoStacks();
    const s = makeStore(true, { dbName });
    s.wrapped.push([{ _id: id(0), title: "live" }, { _id: id(500), title: "live only" }]);
    const p = createPersistence(cfg, { getState: () => s.state, setState: (partial: any) => { Object.assign(s.state, partial); } }, undefined, deriveRegistryMaps(cfg.registry), createIdbCache(cfg));
    await p.hydrate();
    expect(rowOf(s.state.items, id(0)).title).toBe("live");
    expect(rowOf(s.state.items, id(500)).title).toBe("live only");
    expect(rowOf(s.state.items, id(29)).title).toBe("c29");
    let locks = 0;
    for (const leaf of leavesOf(s.state[SHARD_PENDING_KEY].items)) locks += Object.keys(leaf).length;
    // Every create's include came back from disk; the live push carried no lock.
    expect(locks).toBe(30);
  });

  it("the KV cache keeps a flat blob on disk and reshards on load", async () => {
    const data = new Map<string, string>();
    const kv: KVStore = {
      getItem: async (k) => data.get(k) ?? null,
      setItem: async (k, v) => { data.set(k, v); },
      removeItem: async (k) => { data.delete(k); },
    };
    const cfg = config(true, "kv");
    const cache = createKVCache(cfg, kv);
    const { s } = await run(true, { persist: (p, st) => { cache.writePatchesToIDB(p, st); cache.flushMeta?.(); } });
    cache.flushAll();
    await sleep(10);
    const blob = JSON.parse(data.get("kv/collection/items")!);
    expect(Object.keys(blob).some((k) => k.startsWith("§"))).toBe(false);
    expect(blob).toMatchObject(flatRows(s.state.items));
    const loaded = (await createKVCache(cfg, kv).loadCache())!;
    expect(isSharded(loaded.items)).toBe(true);
    expect(loaded[SHARD_PENDING_KEY]).toBeDefined();
  });
});

describe("replication", () => {
  function hub() {
    const ports: Array<(msg: ReplicationMessage) => void> = [];
    return () => {
      const subs = new Set<(msg: ReplicationMessage) => void>();
      const mine = (msg: ReplicationMessage) => queueMicrotask(() => subs.forEach((cb) => cb(msg)));
      ports.push(mine);
      const ch: ReplicationChannel & { sent: ReplicationMessage[] } = {
        sent: [],
        post(msg) { ch.sent.push(msg); for (const p of ports) if (p !== mine) p(msg); },
        onMessage(cb) { subs.add(cb); return () => subs.delete(cb); },
      };
      return ch;
    };
  }
  const applyTo = (s: Store) => (updates: ReplicationUpdate[]) => {
    for (const u of updates) {
      if (u.key !== "items") continue;
      if (u.upserts) s.wrapped.push(u.upserts);
      if (u.removes) for (const rid of u.removes) s.wrapped.record(rid, rowOf(s.state.items, rid) ?? { _id: rid });
    }
  };

  for (const [hostLarge, followerLarge] of [[true, true], [true, false], [false, true]] as const) {
    it(`host ${hostLarge ? "large" : "flat"} → follower ${followerLarge ? "large" : "flat"}: rows on the wire, never containers`, async () => {
      const channel = hub();
      _resetUndoStacks();
      const host = makeStore(hostLarge);
      const follower = makeStore(followerLarge);
      const hostCh = channel();
      const r = createReplicationHost({
        hostId: "h", channel: hostCh, getState: () => host.state, replicatedKeys: ["items"],
        isCollectionKey: () => true, applyUpdates: applyTo(host),
      });
      host.wrapped._setIDBWrite((p: any[], st: any) => r.tee(p, st));
      for (let i = 0; i < 300; i++) host.wrapped.create(id(i), { title: `h${i}` });
      const f = createReplicationFollower({
        selfId: "f", channel: channel(), replicatedKeys: ["items"], isCollectionKey: () => true,
        applyUpdates: applyTo(follower), getState: () => follower.state, helloRetryMs: 50,
      });
      await waitFor(() => f.synced());
      host.wrapped.rename(id(5), "renamed");
      host.wrapped.push([{ _id: id(6), title: "pushed" }]);
      await waitFor(() => rowOf(follower.state.items, id(6))?.title === "pushed");
      expect(flatRows(follower.state.items)).toEqual(flatRows(host.state.items));
      for (const msg of hostCh.sent) {
        const updates = (msg as any).updates ?? [];
        for (const u of updates) for (const row of u.upserts ?? []) expect(typeof row._id).toBe("string");
        expect((msg as any).shape).toBeUndefined();
      }
      r.stop();
      f.stop();
    });
  }

  it("a follower that shards differently never reads the host and runs solo", async () => {
    const channel = hub();
    const host = makeStore(true);
    const follower = makeStore(false);
    const hostCh = channel();
    const r = createReplicationHost({
      hostId: "h", channel: hostCh, getState: () => host.state, replicatedKeys: ["items"],
      isCollectionKey: () => true, applyUpdates: applyTo(host), shape: shardShapeSignature(["items"]),
    });
    host.wrapped._setIDBWrite((p: any[], st: any) => r.tee(p, st));
    host.wrapped.create(id(1), { title: "x" });
    const syncedLog: boolean[] = [];
    const f = createReplicationFollower({
      selfId: "f", channel: channel(), replicatedKeys: ["items"], isCollectionKey: () => true,
      applyUpdates: applyTo(follower), getState: () => follower.state, helloRetryMs: 20, onSynced: (v) => syncedLog.push(v),
    });
    await sleep(120);
    host.wrapped.create(id(2), { title: "y" });
    await sleep(30);
    expect(f.synced()).toBe(false);
    expect(rowOf(follower.state.items, id(1))).toBeUndefined();
    expect(hostCh.sent.filter((m) => m.type === "snapshotChunk" || m.type === "snapshot")).toHaveLength(0);
    expect(hostCh.sent.every((m) => (m as any).shape === shardShapeSignature(["items"]))).toBe(true);
    r.stop();
    f.stop();
  });

  it("peers that agree on a shape sync, and say so on every message", async () => {
    const channel = hub();
    const shape = shardShapeSignature(["items"]);
    const host = makeStore(true);
    const follower = makeStore(true);
    const hostCh = channel();
    const r = createReplicationHost({
      hostId: "h", channel: hostCh, getState: () => host.state, replicatedKeys: ["items"],
      isCollectionKey: () => true, applyUpdates: applyTo(host), shape,
    });
    host.wrapped._setIDBWrite((p: any[], st: any) => r.tee(p, st));
    host.wrapped.create(id(1), { title: "x" });
    const fCh = channel();
    const f = createReplicationFollower({
      selfId: "f", channel: fCh, replicatedKeys: ["items"], isCollectionKey: () => true,
      applyUpdates: applyTo(follower), getState: () => follower.state, helloRetryMs: 50, shape,
    });
    await waitFor(() => f.synced());
    expect(rowOf(follower.state.items, id(1))?.title).toBe("x");
    expect([...hostCh.sent, ...fCh.sent].every((m) => (m as any).shape === shape)).toBe(true);
    r.stop();
    f.stop();
  });
});

describe("the scenario does what it says", () => {
  it("each step changes what it names", async () => {
    const { trace } = await run(true);
    const at = (step: string) => trace.find((t) => t.step === step)!;
    expect(Object.keys(at("created").locks).filter((k) => !k.includes(":", 6))).toHaveLength(40);
    expect(at("stale push held").items[id(1)].title).toBe("one");
    expect(at("stale push held").locks[`items:${id(1)}:title`].seen).toEqual(["stale"]);
    expect(at("echo retired").locks[`items:${id(1)}:title`]).toBeUndefined();
    expect(at("removed stays out").items[id(7)]).toBeUndefined();
    expect(at("removed stays out").locks[`items:${id(7)}`].type).toBe("exclude");
    expect(at("undo remove").items[id(8)]).toBeDefined();
    expect(at("undo remove 2").items[id(7)]).toBeDefined();
    expect(at("redo remove").items[id(7)]).toBeUndefined();
    expect(at("redo remove").items[id(8)]).toBeDefined();
    expect(at("redo bulk").items[id(3)].v).toBe(9);
    expect(at("hand lock").locks[`items:${id(9)}:note`].value).toBe("hand");
    expect(at("refused painted").items[id(10)].title).toBe("refused");
    expect(at("refused rolled back").locks[`items:${id(10)}:title`]).toBeUndefined();
    expect(at("record + overlay").items[id(11)].title).toBe("rec");
    expect(at("record + overlay").items[id(12)].v).toBe(42);
    expect(at("snapshot push").items[id(30)]).toBeUndefined();
    expect(at("reset to empty").items).toEqual({});
    expect(Object.keys(at("created after reset").items)).toHaveLength(10);
    expect(at("edited").locks[`items:${id(6)}:title`].hideAck).toBe(77);
  });
});

describe("safety nets", () => {
  it("a lock of a large key written into the flat map moves to shardPending and still protects", () => {
    const s = makeStore(true);
    s.wrapped.create(id(1), { title: "x" });
    s.wrapped.flatLock(id(1));
    expect(Object.keys(s.state.pending).filter((k) => k.startsWith("items:"))).toEqual([]);
    let found: any;
    forEachLock(s.state, "items", (k, e) => { if (k === `items:${id(1)}:flag`) found = e; });
    expect(found).toMatchObject({ type: "field", value: 1 });
    // The lock the action planted on the same cell wins, as on a flat key.
    expect(found.ts).not.toBe(1);
    let ghost: any;
    forEachLock(s.state, "items", (k, e) => { if (k === `items:${id(1)}:ghost`) ghost = e; });
    expect(ghost).toMatchObject({ type: "field", value: "g", ts: 1 });
    s.wrapped.push([{ _id: id(1), title: "x", ghost: "server" }]);
    expect(rowOf(s.state.items, id(1)).ghost).toBe("g");
    s.wrapped.push([{ _id: id(1), title: "x", flag: 0 }]);
    expect(rowOf(s.state.items, id(1)).flag).toBe(1);
  });

  it("locks persist one meta row per bucket, and only the buckets a write touched", async () => {
    const dbName = "idb-bucket-rows";
    const cfg = config(true, dbName);
    const cache = createIdbCache(cfg);
    const s = makeStore(true, { dbName, persist: (p, st) => { cache.writePatchesToIDB(p, st); cache.flushMeta?.(); } });
    for (let i = 0; i < 50; i++) s.wrapped.create(id(i), { title: `t${i}` });
    await sleep(30);
    const metaKeys = (await (cache.db as any).meta.toArray()).map((r: any) => r.key).filter((k: string) => k.startsWith(SHARD_PENDING_KEY));
    let buckets = 0;
    for (const leaf of leavesOf(s.state[SHARD_PENDING_KEY].items)) if (Object.keys(leaf).length) buckets++;
    expect(metaKeys).toHaveLength(buckets);
    for (const k of metaKeys) expect(k.split(":")).toHaveLength(4);
    const put = (cache.db as any).meta.bulkPut.bind((cache.db as any).meta);
    let rows = 0;
    (cache.db as any).meta.bulkPut = (items: any[]) => { rows += items.length; return put(items); };
    s.wrapped.rename(id(3), "renamed");
    expect(rows).toBe(1);
    s.wrapped.push(Array.from({ length: 50 }, (_, i) => ({ _id: id(i), title: i === 3 ? "renamed" : `t${i}` })));
    await sleep(30);
    expect((await (cache.db as any).meta.toArray()).filter((r: any) => r.key.startsWith(SHARD_PENDING_KEY))).toHaveLength(0);
  });
});

describe("random sequences", () => {
  // A small PRNG so a failing seed replays.
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  async function randomRun(large: boolean, seed: number, steps: number) {
    _resetUndoStacks();
    const s = makeStore(large);
    const r = rng(seed);
    const pick = (n: number) => Math.floor(r() * n);
    // Sorted: key order is not part of the contract (a container iterates in shard order).
    const live = () => Object.keys(flatRows(s.state.items)).sort();
    const trace: any[] = [];
    // A clock that moves one tick per step in both runs: undo restamps with it,
    // and a restamp landing in the same millisecond as the last one is a no-op.
    const realNow = Date.now;
    let tick = 1_800_000_000_000 + seed * 1_000_000;
    Date.now = () => tick;
    try {
    for (let step = 0; step < steps; step++) {
      tick += 1;
      const op = pick(12);
      const rid = id(pick(60));
      const existing = live();
      const some = existing.length ? existing[pick(existing.length)]! : rid;
      if (op === 0 || existing.length < 5) s.wrapped.create(rid, { title: `c${step}`, v: step, updated_at: step });
      else if (op === 1) s.wrapped.rename(some, `r${step}`);
      else if (op === 2) s.wrapped.bulk(existing.filter(() => r() < 0.3), step);
      else if (op === 3) s.wrapped.remove(some);
      else if (op === 4) {
        const rows = Array.from({ length: 1 + pick(15) }, () => {
          const row = rowOf(s.state.items, id(pick(70)));
          const rr = row && r() < 0.6 ? { ...row } : { _id: id(pick(70)), title: `s${step}`, v: pick(5) };
          return { ...rr, updated_at: step + 1000 };
        });
        s.wrapped.push(rows, r() < 0.15 ? { isDelta: false } : r() < 0.1 ? { isDelta: true, pruneAbsentScope: (x: any) => x._id < id(20) } : undefined);
      } else if (op === 5) performUndo();
      else if (op === 6) performRedo();
      else if (op === 7) s.wrapped.record(some, { _id: some, title: `rec${step}`, v: step });
      else if (op === 8) s.wrapped.overlay({ [some]: { v: -step } });
      else if (op === 9) s.wrapped.hide(some);
      else if (op === 10) {
        s.refuse(["rename"]);
        s.wrapped.rename(some, `refused${step}`);
        await sleep(1);
        s.refuse([]);
      } else s.wrapped.handLock(some);
      trace.push({ step, op, ...view(s) });
    }
    } finally {
      Date.now = realNow;
    }
    await sleep(5);
    trace.push({ step: "settled", ...view(s) });
    return { trace, dispatched: unclock(s.dispatched) };
  }

  // SHARD_SEEDS=200 SHARD_STEPS=300 bun test src/sharded.engine.test.ts -t seed  for a wider sweep.
  const seeds = Number(process.env.SHARD_SEEDS ?? 12);
  const steps = Number(process.env.SHARD_STEPS ?? 150);
  for (let seed = 1; seed <= seeds; seed++) {
    it(`seed ${seed}`, async () => {
      const flat = await randomRun(false, seed, steps);
      const large = await randomRun(true, seed, steps);
      for (let i = 0; i < flat.trace.length; i++) {
        const sorted = (v: any): string => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1))) : x));
        if (sorted(large.trace[i]) !== sorted(flat.trace[i]) && process.env.SHARD_DEBUG) {
          const prev = flat.trace[i - 1];
          console.log("first divergence at", i, "op", flat.trace[i].op, "prev op", prev?.op);
          const d = (a: any, b: any, p = ""): void => { for (const k of new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])) { if (JSON.stringify(a?.[k]) === JSON.stringify(b?.[k])) continue; if (a?.[k] && b?.[k] && typeof a[k] === "object" && p.split("/").length < 3) d(a[k], b[k], p + "/" + k); else console.log(p + "/" + k, "flat", JSON.stringify(a?.[k]), "large", JSON.stringify(b?.[k])); } };
          d(flat.trace[i], large.trace[i]);
        }
        expect(large.trace[i]).toEqual(flat.trace[i]);
      }
      expect(large.dispatched).toEqual(flat.dispatched);
    });
  }
});

describe("review round 1 regressions: a moved flat lock", () => {
  it("is lifted by a refusal, as on a flat key", async () => {
    for (const large of [false, true]) {
      _resetUndoStacks();
      const s = makeStore(large);
      s.wrapped.create(id(1), { title: "old" });
      s.refuse(["flatLock"]);
      s.wrapped.flatLock(id(1));
      await waitFor(() => rowOf(s.state.items, id(1))?.flag === undefined);
      const locks: Record<string, any> = {};
      forEachLock(s.state, "items", (k, e) => { locks[k] = e; });
      expect(locks[`items:${id(1)}:ghost`]).toBeUndefined();
      expect(locks[`items:${id(1)}:flag`]).toBeUndefined();
    }
  });
});

describe("tester F1: several syncs in one draft", () => {
  // A second syncTable in the same draft started from original(draft) and
  // put back the lock the first one retired (flat path, baseline included).
  for (const large of [false, true]) {
    it(`${large ? "large" : "flat"}: a lock one sync retires stays retired after the next`, () => {
      _resetUndoStacks();
      const cfg = config(large);
      const engine = createSyncEngine(cfg);
      let state: any;
      const set = (n: any, r?: boolean) => { state = r ? n : { ...state, ...n }; };
      const w = mutativeMiddleware(() => ({
        items: {} as any, notes: {} as any, pending: {} as any,
        seed: sync(function (this: any) { engine.syncTable(this, "items", [{ _id: id(1), n: 1, updated_at: 1 }]); }),
        edit: action(function (this: any) { rowOf(this.items, id(1)).n = 2; }),
        addNote: action(function (this: any) { this.notes[id(1)] = { _id: id(1), text: "a" }; }),
        both: sync(function (this: any) {
          engine.syncTable(this, "items", [{ _id: id(1), n: 2, updated_at: 5 }]);
          engine.syncTable(this, "notes", [{ _id: id(1), text: "b", updated_at: 5 }]);
        }),
        twice: sync(function (this: any) {
          engine.syncTable(this, "items", [{ _id: id(2), n: 9 }]);
          engine.syncTable(this, "items", [{ _id: id(3), n: 9 }]);
        }),
        recordThenTable: sync(function (this: any) {
          engine.syncRecord(this, "items", id(4), { _id: id(4), n: 4 });
          engine.syncTable(this, "items", [{ _id: id(5), n: 5 }]);
        }),
      }), cfg, { retryDelays: [], lockManager: null })(set, () => state, { setState: (p: any) => set(p) });
      state = w;
      w._setDispatch(async () => ({}));
      w.seed();
      w.edit();
      w.addNote();
      w.both();
      const locks: string[] = [];
      forEachLock(state, "items", (k) => locks.push(k));
      forEachLock(state, "notes", (k) => locks.push(k));
      expect(locks).toEqual([]);
      w.twice();
      expect(rowOf(state.items, id(2))?.n).toBe(9);
      expect(rowOf(state.items, id(3))?.n).toBe(9);
      w.recordThenTable();
      expect(rowOf(state.items, id(4))?.n).toBe(4);
      expect(rowOf(state.items, id(5))?.n).toBe(5);
    });
  }
});

describe("review round 3 regressions: recipes in one draft", () => {
  const { create } = require("mutative");
  it("a transform's whole-field write feeds the next syncTable", () => {
    const cfg: PlatformConfig = {
      dbName: "x", dbVersion: 1,
      registry: { items: { persistence: { kind: "collection", key: "items" }, localFirst: true } },
      syncRegistry: { items: { isDelta: true, transform(draft: any) { draft.items = { ...draft.items, local: { _id: "local", v: 2 } }; } } },
    };
    const engine = createSyncEngine(cfg);
    const next: any = create({ items: {}, pending: {} }, (d: any) => {
      engine.syncTable(d, "items", [{ _id: "a", v: 1 }]);
      engine.syncTable(d, "items", [{ _id: "b", v: 3 }], { transform: undefined });
    });
    expect(Object.keys(next.items).sort()).toEqual(["a", "b", "local"]);
  });

  it("a list overlay reads the list the draft holds now", () => {
    const engine = createSyncEngine({
      dbName: "x", dbVersion: 1,
      registry: { members: { persistence: { kind: "meta", key: "members" }, localFirst: true } },
      syncRegistry: { members: { kind: "list" } },
    });
    const next: any = create({ members: [], pending: { "members:m1": { type: "include", ts: 1 } } }, (d: any) => {
      d.members = [{ _id: "m1", name: "local" }];
      engine.syncTable(d, "members", []);
    });
    expect(next.members.map((r: any) => r._id)).toEqual(["m1"]);
    expect(next.pending["members:m1"]).toBeDefined();
  });

  it("a no-op sync of a large key still lands the container over a flat value", () => {
    const engine = createSyncEngine(config(true));
    const flat = { [id(1)]: { _id: id(1), title: "x", updated_at: 1 } };
    const next: any = create({ items: flat, pending: {} }, (d: any) => {
      engine.syncTable(d, "items", [{ _id: id(1), title: "x", updated_at: 1 }]);
    });
    expect(isSharded(next.items)).toBe(true);
    expect(rowOf(next.items, id(1))).toEqual(flat[id(1)]);
  });

  it("a no-op overlay marks nothing, so an unrelated sync copies nothing", () => {
    const engine = createSyncEngine(config(false));
    create({ items: { a: { _id: "a", v: 1 } }, notes: {}, pending: {} }, (d: any) => {
      engine.syncOverlay(d, "items", { a: { v: 1 } });
      engine.syncTable(d, "notes", [{ _id: "n", text: "t" }]);
      expect(Object.keys(d.items)).toEqual(["a"]);
    });
  });
});

describe("tester F5: same-version pushes in one draft", () => {
  const { create } = require("mutative");
  // The large path judged its no-op bail against the base state, so after an
  // earlier recipe in the draft wrote the key, a second push carrying the same
  // updated_at replaced the row instead of being dropped as a stale echo.
  for (const large of [false, true]) {
    it(`${large ? "large" : "flat"}: two pushes in one draft keep what two sync() calls keep`, () => {
      const engine = createSyncEngine(config(large));
      const first = [{ _id: id(7), n: 1, title: "b", updated_at: 3 }];
      const second = [{ _id: id(7), n: 0, title: "a", updated_at: 3 }];
      const init = { items: large ? emptySharded() : {}, pending: {} };
      const oneDraft: any = create(init, (d: any) => {
        engine.syncTable(d, "items", structuredClone(first));
        engine.syncTable(d, "items", structuredClone(second));
      });
      let twoCalls: any = create(init, (d: any) => { engine.syncTable(d, "items", structuredClone(first)); });
      twoCalls = create(twoCalls, (d: any) => { engine.syncTable(d, "items", structuredClone(second)); });
      expect(rowOf(oneDraft.items, id(7))).toEqual(rowOf(twoCalls.items, id(7)));
      expect(rowOf(oneDraft.items, id(7))?.title).toBe("b");
    });
  }
});

describe("tester F6: recipes in one draft never write outside it", () => {
  const { create } = require("mutative");
  // A value assigned into a draft reads back raw, so syncOverlay and
  // syncRecord after a syncTable in the same draft edited the caller's
  // payload rows (and rows shared with the previous state) in place.
  for (const large of [false, true]) {
    it(`${large ? "large" : "flat"}: overlay and record after a push leave the payload and the previous state alone`, () => {
      const engine = createSyncEngine(config(large));
      const prev: any = create({ items: large ? emptySharded() : {}, pending: {} }, (d: any) => {
        engine.syncTable(d, "items", [{ _id: id(1), title: "kept", updated_at: 1 }]);
      });
      const before = JSON.stringify(flatRows(prev.items));
      const payload = [{ _id: id(2), n: 0, title: "b", updated_at: 2 }];
      const next: any = create(prev, (d: any) => {
        engine.syncTable(d, "items", payload);
        engine.syncOverlay(d, "items", { [id(2)]: { title: "o" }, [id(1)]: { title: "o1" } });
        engine.syncRecord(d, "items", id(2), { _id: id(2), n: 5 });
      });
      expect(payload[0]).toEqual({ _id: id(2), n: 0, title: "b", updated_at: 2 });
      expect(JSON.stringify(flatRows(prev.items))).toBe(before);
      expect(rowOf(next.items, id(2))).toMatchObject({ title: "o", n: 5 });
      expect(rowOf(next.items, id(1))?.title).toBe("o1");
    });
  }
});

describe("review 7: a stray top-level row is edited where it is read", () => {
  const { create } = require("mutative");
  it("syncRecord and syncOverlay after a raw top-level write in one draft", () => {
    const engine = createSyncEngine(config(true));
    const next: any = create({ items: emptySharded(), pending: {} }, (d: any) => {
      d.items[id(1)] = { _id: id(1), n: 1 };
      engine.syncRecord(d, "items", id(1), { _id: id(1), n: 2 });
      engine.syncOverlay(d, "items", { [id(1)]: { title: "o" } });
    });
    expect(rowOf(next.items, id(1))).toMatchObject({ n: 2, title: "o" });
  });
});
