// What reaches disk: a stub row that left memory leaves disk (it was removed or
// superseded by its server twin), a server row that left memory stays unless an
// exclude removed it, and the outbox table carries no secondary index.
import { describe, expect, it } from "bun:test";
import Dexie from "dexie";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createIdbCache } from "./idbCache";
import { createKVCache, type KVStore } from "./kvCache";
import { rowOf, flatRows, shardify } from "./shards";
import { lockSaw, seenValue } from "./syncProtocol";
import type { PlatformConfig } from "./types";

(Dexie as any).dependencies.indexedDB = new IDBFactory();
(Dexie as any).dependencies.IDBKeyRange = IDBKeyRange;

const SERVER_A = "a".repeat(32);
const SERVER_B = "b".repeat(32);
const STUB = "tmp_1";

let n = 0;
function config(large: boolean): PlatformConfig {
  return {
    dbName: `cache-disk-${n++}`,
    dbVersion: 1,
    registry: {
      items: { persistence: { kind: "collection", key: "items" }, ...(large ? { large: true } : {}) },
      pending: { persistence: { kind: "meta", key: "pending" } },
    },
    syncRegistry: {},
  } as unknown as PlatformConfig;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const patchRows = (...ids: string[]) => ids.map((id) => ({ op: "replace" as const, path: ["items", id], value: null }));
const shape = (large: boolean, rows: Record<string, any>) => (large ? shardify(rows) : rows);

function memoryKV(): KVStore {
  const m = new Map<string, string>();
  return {
    getItem: async (k) => m.get(k) ?? null,
    setItem: async (k, v) => void m.set(k, v),
    removeItem: async (k) => void m.delete(k),
  };
}

describe("rows leaving memory", () => {
  for (const large of [false, true]) {
    it(`a superseded stub leaves disk and a windowed-out server row stays (${large ? "large" : "flat"})`, async () => {
      const cfg = config(large);
      const cache = createIdbCache(cfg);
      const stub = { _id: STUB, title: "draft" };
      const a = { _id: SERVER_A, title: "kept" };
      cache.writePatchesToIDB(patchRows(STUB, SERVER_A), { items: shape(large, { [STUB]: stub, [SERVER_A]: a }), pending: {} });
      await sleep(20);

      // The server twin replaces the stub, and a windowed payload drops A.
      const b = { _id: SERVER_B, title: "draft" };
      cache.writePatchesToIDB(patchRows(STUB, SERVER_A, SERVER_B), { items: shape(large, { [SERVER_B]: b }), pending: {} });
      await sleep(20);

      const loaded = (await createIdbCache(cfg).loadCache())!;
      const rows = large ? flatRows(loaded.items) : loaded.items;
      expect(Object.keys(rows).sort()).toEqual([SERVER_A, SERVER_B]);
      expect(rowOf(loaded.items, STUB)).toBeUndefined();
    });
  }

  it("the KV cache applies the same rule", async () => {
    const kv = memoryKV();
    const cfg = config(false);
    const cache = createKVCache(cfg, kv);
    cache.writePatchesToIDB(patchRows(STUB, SERVER_A), { items: { [STUB]: { _id: STUB }, [SERVER_A]: { _id: SERVER_A } }, pending: {} });
    cache.flushAll();
    cache.writePatchesToIDB(patchRows(STUB, SERVER_A, SERVER_B), { items: { [SERVER_B]: { _id: SERVER_B } }, pending: {} });
    cache.flushAll();
    await sleep(10);

    const loaded = (await createKVCache(cfg, kv).loadCache())!;
    expect(Object.keys(loaded.items).sort()).toEqual([SERVER_A, SERVER_B]);
  });
});

describe("dispatch outbox", () => {
  it("updateDispatch rewrites a parked row and leaves a removed one removed (F26)", async () => {
    const cache = createIdbCache(config(false));
    await cache.enqueueDispatch({ id: "o1", ts: 1, patches: { t: { r: { a: 1, b: 2 } } } } as any);
    await cache.updateDispatch!("o1", (e) => ({ ...e, patches: { t: { r: { b: 2 } } } }));
    await cache.updateDispatch!("gone", (e) => e);
    expect(await cache.loadOutbox()).toEqual([{ id: "o1", ts: 1, patches: { t: { r: { b: 2 } } } }] as any);
  });

  it("has no secondary index and still loads in stamp order", async () => {
    const cache = createIdbCache(config(false));
    await cache.enqueueDispatch({ id: "o2", ts: 2 } as any);
    await cache.enqueueDispatch({ id: "o1", ts: 1 } as any);
    expect(cache.db.table("dispatchOutbox").schema.indexes).toEqual([]);
    // A row new to the outbox is stamped past every row already there (F39):
    // o1 was written after o2, so it is stored at 3 and loads after it.
    expect((await cache.loadOutbox()).map((e) => [e.id, e.ts])).toEqual([["o2", 2], ["o1", 3]]);
  });

  it("tester F39: two windows minting at once never store one stamp", async () => {
    const cfg = config(false);
    const a = createIdbCache(cfg);
    const b = createIdbCache(cfg);
    const ts = Date.now();
    const stamps = await Promise.all([
      a.enqueueDispatch({ id: "wa", ts } as any),
      b.enqueueDispatch({ id: "wb", ts } as any),
      a.enqueueDispatch({ id: "wa2", ts } as any),
      b.enqueueDispatch({ id: "wb2", ts } as any),
    ]);
    expect(new Set(stamps).size).toBe(4);
    const rows = await a.loadOutbox();
    expect(new Set(rows.map((r) => r.ts)).size).toBe(4);
    // A row put again keeps its stamp.
    const again = await a.enqueueDispatch({ ...rows[0]!, ts: rows[0]!.ts } as any);
    expect(again).toBe(rows[0]!.ts);
  });

  it("opens a database written with the old ts index, keeping its rows", async () => {
    const cfg = config(false);
    const old = new Dexie(cfg.dbName);
    old.version(cfg.dbVersion).stores({ meta: "key", dispatchOutbox: "id, ts", items: "_id" });
    await old.table("dispatchOutbox").put({ id: "o1", ts: 1 });
    old.close();

    const cache = createIdbCache(cfg);
    expect((await cache.loadOutbox()).map((e) => e.id)).toEqual(["o1"]);
    expect(cache.db.table("dispatchOutbox").schema.indexes).toEqual([]);
  });
});

describe("tester F31: a loaded row shows the value of the field lock held on it", () => {
  // The row and the lock map reach disk separately: a row the store dropped
  // keeps its old values on disk while a lock on it (a follower's unanswered
  // write the host mirrors) is kept, and a reload must show the lock's value.
  for (const large of [false, true]) {
    it(`IndexedDB cache (${large ? "large" : "flat"})`, async () => {
      const cfg = config(large);
      const cache = createIdbCache(cfg);
      const lock = { type: "field", value: true, ts: 1, lock: "L97", mirror: true };
      cache.writePatchesToIDB(patchRows(SERVER_A), { items: shape(large, { [SERVER_A]: { _id: SERVER_A, done: false } }), pending: {} });
      cache.writePatchesToIDB([{ op: "replace", path: ["pending"], value: { [`items:${SERVER_A}:done`]: lock } }], { items: shape(large, { [SERVER_A]: { _id: SERVER_A, done: false } }), pending: { [`items:${SERVER_A}:done`]: lock } });
      await sleep(30);
      const loaded = (await createIdbCache(cfg).loadCache())!;
      expect(rowOf(loaded.items, SERVER_A)).toMatchObject({ done: true });
    });
  }

  it("KV cache", async () => {
    const kv = memoryKV();
    const cfg = config(false);
    const cache = createKVCache(cfg, kv);
    const lock = { type: "field", value: true, ts: 1, lock: "L97", mirror: true };
    cache.writePatchesToIDB(patchRows(SERVER_A), { items: { [SERVER_A]: { _id: SERVER_A, done: false } }, pending: {} });
    cache.writePatchesToIDB([{ op: "replace", path: ["pending"], value: { [`items:${SERVER_A}:done`]: lock } }], { items: { [SERVER_A]: { _id: SERVER_A, done: false } }, pending: { [`items:${SERVER_A}:done`]: lock } });
    cache.flushAll();
    await sleep(20);
    const loaded = (await createKVCache(cfg, kv).loadCache())!;
    expect(loaded.items[SERVER_A]).toMatchObject({ done: true });
  });
});

describe("tester F35: absent stays absent through a cache's JSON", () => {
  it("KV cache: a lock that clears a field loads as absent over the row's old value, and its record of an absent server field stays absent", async () => {
    const kv = memoryKV();
    const cfg = config(false);
    const cache = createKVCache(cfg, kv);
    const row = { _id: SERVER_A, done: false, note: "old" };
    const lock = { type: "field", value: undefined, ts: 1, lock: "L35", seen: [lockSaw({ type: "field" } as any, undefined).seen![0]] };
    cache.writePatchesToIDB(patchRows(SERVER_A), { items: { [SERVER_A]: row }, pending: {} });
    cache.writePatchesToIDB([{ op: "replace", path: ["pending"], value: { [`items:${SERVER_A}:note`]: lock } }], { items: { [SERVER_A]: row }, pending: { [`items:${SERVER_A}:note`]: lock } });
    cache.flushAll();
    await sleep(20);
    const loaded = (await createKVCache(cfg, kv).loadCache())!;
    expect("note" in loaded.items[SERVER_A]).toBe(false);
    expect(seenValue(loaded.pending[`items:${SERVER_A}:note`].seen[0])).toBeUndefined();
  });
});

describe("mixed versions: an absent record reaches IndexedDB as undefined", () => {
  // IndexedDB keeps undefined inside an array (structured clone); a tab on an
  // older build sharing the database reads it as absent, where the sentinel
  // string would land in the row.
  it("the pending map an IndexedDB cache writes holds undefined, and reads back as absent", async () => {
    const cfg = config(false);
    const cache = createIdbCache(cfg);
    const lock = { type: "field", value: "x", ts: 1, lock: "L35", seen: [lockSaw({ type: "field" } as any, undefined).seen![0]] };
    cache.writePatchesToIDB(patchRows(SERVER_A), { items: { [SERVER_A]: { _id: SERVER_A, done: false } }, pending: {} });
    cache.writePatchesToIDB([{ op: "replace", path: ["pending"], value: { [`items:${SERVER_A}:note`]: lock } }], { items: { [SERVER_A]: { _id: SERVER_A, done: false } }, pending: { [`items:${SERVER_A}:note`]: lock } });
    await sleep(30);
    const loaded = (await createIdbCache(cfg).loadCache())!;
    const seen = loaded.pending[`items:${SERVER_A}:note`].seen;
    expect(seen).toEqual([undefined]);
    expect(seenValue(seen[0])).toBeUndefined();
  });
});
