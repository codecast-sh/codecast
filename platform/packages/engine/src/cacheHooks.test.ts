// The app's rules for the IndexedDB cache (PlatformConfig.cache) and the
// registry fields the cache reads (indexes, hydrateRow).
import { describe, expect, it } from "bun:test";
import Dexie from "dexie";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createIdbCache } from "./idbCache";
import type { CacheHooks, OutboxEntry, PlatformConfig } from "./types";

(Dexie as any).dependencies.indexedDB = new IDBFactory();
(Dexie as any).dependencies.IDBKeyRange = IDBKeyRange;

const A = "a".repeat(32);
const B = "b".repeat(32);
const C = "c".repeat(32);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rowPatches = (key: string, ...ids: string[]) => ids.map((id) => ({ op: "replace" as const, path: [key, id], value: null }));

let n = 0;
function config(cache: CacheHooks = {}): PlatformConfig {
  return {
    dbName: `cache-hooks-${n++}`,
    dbVersion: 1,
    registry: {
      items: {
        persistence: { kind: "collection", key: "items" },
        indexes: "_id, doc_id",
        hydrateRow: (row: any) => (row.big ? { ...row, big: undefined } : row),
      },
      notes: { persistence: { kind: "collection", key: "notes" } },
      pending: { persistence: { kind: "meta", key: "pending" } },
      focus: { persistence: { kind: "meta", key: "focus" } },
    },
    syncRegistry: {},
    cache,
  } as unknown as PlatformConfig;
}

describe("schema", () => {
  it("takes each collection's indexes from the registry, and the app's extra tables", async () => {
    const cache = createIdbCache(config({ extraTables: { journal: "key, at" } }));
    await cache.db.open();
    expect(cache.db.table("items").schema.indexes.map((i) => i.name)).toEqual(["doc_id"]);
    expect(cache.db.table("notes").schema.indexes).toEqual([]);
    expect(cache.db.table("journal").schema.primKey.name).toBe("key");
  });

  it("tells the app when the open went through", async () => {
    const seen: boolean[] = [];
    const cache = createIdbCache(config({ onUpgradeBlocked: (b) => void seen.push(b) }));
    await cache.db.open();
    expect(seen).toEqual([false]);
  });
});

describe("which deletes reach disk", () => {
  it("asks the app's rule, and diffs every row when the app says a write needs it", async () => {
    const allowed = new Set<string>();
    let full = false;
    const written: string[] = [];
    const cfg = config({
      deleteAllowed: (_k, id) => allowed.has(id),
      needsFullDiff: () => full,
      fullDiffWritten: (k) => void written.push(k),
    });
    const cache = createIdbCache(cfg);
    cache.writePatchesToIDB(rowPatches("items", A, B, C), { items: { [A]: { _id: A }, [B]: { _id: B }, [C]: { _id: C } }, pending: {} });
    await sleep(20);
    // B leaves memory with no patch naming it: only a full diff sees it, and the rule allows it.
    allowed.add(B);
    full = true;
    cache.writePatchesToIDB(rowPatches("items", A), { items: { [A]: { _id: A, t: 1 }, [C]: { _id: C } }, pending: {} });
    await sleep(20);
    expect(written).toEqual(["items", "items"]);
    const loaded = (await createIdbCache(cfg).loadCache())!;
    expect(Object.keys(loaded.items).sort()).toEqual([A, C]);
  });
});

describe("loads", () => {
  async function seeded(cache: CacheHooks = {}) {
    const cfg = config(cache);
    const writer = createIdbCache(cfg);
    writer.writePatchesToIDB(
      [...rowPatches("items", A, B), ...rowPatches("notes", C), { op: "replace", path: ["focus"], value: A }, { op: "replace", path: ["pending"], value: {} }],
      { items: { [A]: { _id: A, big: "x" }, [B]: { _id: B } }, notes: { [C]: { _id: C } }, focus: A, pending: { [`items:${A}:t`]: { type: "field", value: 1 } } },
    );
    writer.flushMeta?.();
    await writer.db.table("meta").put({ key: "journal:1", value: "app's own row" });
    await sleep(20);
    return cfg;
  }

  it("loads only the keys asked for, and never returns the app's own meta rows", async () => {
    const cfg = await seeded();
    const some = (await createIdbCache(cfg).loadCache(["notes", "focus"]))!;
    expect(Object.keys(some).sort()).toEqual(["focus", "notes"]);
    const all = (await createIdbCache(cfg).loadCache())!;
    expect(Object.keys(all).sort()).toEqual(["focus", "items", "notes", "pending"]);
  });

  it("keeps what the app's retention keeps (given the meta and the caller's context), and drops the rest from disk", async () => {
    let saw: Record<string, any> = {};
    const cfg = await seeded({
      retain: (key, rows, meta) => {
        if (key !== "items") return undefined;
        saw = meta;
        return { keep: rows.filter((r) => r._id === meta.focus), drop: rows.filter((r) => r._id !== meta.focus).map((r) => r._id) };
      },
    });
    const loaded = (await createIdbCache(cfg).loadCache(undefined, { user: "u1" }))!;
    expect(Object.keys(loaded.items)).toEqual([A]);
    expect(saw).toMatchObject({ focus: A, user: "u1" });
    await sleep(20);
    expect(await createIdbCache(cfg).db.table("items").count()).toBe(1);
  });

  it("trims rows through the registry's hydrateRow and writes them back", async () => {
    const cfg = await seeded();
    const loaded = (await createIdbCache(cfg).loadCache())!;
    expect(loaded.items[A].big).toBeUndefined();
    await sleep(20);
    expect((await createIdbCache(cfg).db.table("items").get(A)).big).toBeUndefined();
  });

  it("lets the app trim the result after the load", async () => {
    const cfg = await seeded({ afterLoad: (result, meta) => { if (meta.focus) result.focus = "trimmed"; } });
    expect((await createIdbCache(cfg).loadCache())!.focus).toBe("trimmed");
  });
});

describe("writes", () => {
  it("reach disk only while the app allows it", async () => {
    let may = false;
    const cfg = config({ canWrite: () => may });
    const cache = createIdbCache(cfg);
    cache.writePatchesToIDB(rowPatches("items", A), { items: { [A]: { _id: A } }, pending: {} });
    await cache.enqueueDispatch({ id: "o1", ts: 1 } as OutboxEntry);
    await sleep(20);
    expect(await cache.db.table("items").count()).toBe(0);
    expect(await cache.loadOutbox()).toEqual([]);
    may = true;
    await cache.enqueueDispatch({ id: "o2", ts: 2 } as OutboxEntry);
    expect((await cache.loadOutbox()).map((e) => e.id)).toEqual(["o2"]);
  });

  it("stores the outbox entry as the app makes it storable, or not at all", async () => {
    const cache = createIdbCache(config({ storableOutbox: (e) => (e.id === "skip" ? null : { ...e, args: "stored" }) }));
    await cache.enqueueDispatch({ id: "keep", ts: 1, args: () => 1 } as unknown as OutboxEntry);
    await cache.enqueueDispatch({ id: "skip", ts: 2 } as OutboxEntry);
    expect((await cache.loadOutbox()).map((e) => [e.id, e.args])).toEqual([["keep", "stored"]]);
  });

  it("a purge keeps the meta rows the app names and leaves the database open", async () => {
    const cache = createIdbCache(config());
    await cache.db.table("meta").bulkPut([{ key: "journal:1", value: "mine" }, { key: "focus", value: A }]);
    await cache.purgeLocalCache({ keepMeta: (k) => k.startsWith("journal:") });
    expect(await cache.db.table("meta").toArray()).toEqual([{ key: "journal:1", value: "mine" }]);
    cache.writePatchesToIDB(rowPatches("items", B), { items: { [B]: { _id: B } }, pending: {} });
    await sleep(20);
    expect(await cache.db.table("items").count()).toBe(1);
  });
});
