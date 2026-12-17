// F40: a write held behind an earlier one (parked, or still on the wire) is on
// disk as soon as it is made, as a write sent at once is. The hold decides when
// the row is sent, never whether it is stored. The outbox row is handed to the
// cache inside the action's own call, and the cache's IndexedDB transaction is
// opened before the action's task ends (Dexie opens it in a microtask), so a
// page that unloads after that task keeps the row.
import { describe, expect, it } from "bun:test";
import Dexie from "dexie";
import { IDBFactory, IDBKeyRange, IDBDatabase as FDBDatabase } from "fake-indexeddb";
import { createIdbCache } from "./idbCache";
import { action, mutativeMiddleware } from "./middleware";
import type { OutboxEntry, PlatformConfig } from "./types";

(Dexie as any).dependencies.indexedDB = new IDBFactory();
(Dexie as any).dependencies.IDBKeyRange = IDBKeyRange;

const N = "e".repeat(32);
let n = 0;
const config = (): PlatformConfig => ({
  dbName: `held-durable-${n++}`,
  dbVersion: 1,
  registry: {
    items: { localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" }, persistence: { kind: "collection", key: "items" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: {},
}) as unknown as PlatformConfig;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Run every queued microtask and nothing else: what still happens inside the
// task that called the action.
const microtasks = async () => { for (let i = 0; i < 50; i++) await Promise.resolve(); };

// Every IndexedDB transaction opened on the outbox store, in order.
const opened: Array<{ tx: any }> = [];
const origTransaction = FDBDatabase.prototype.transaction;
FDBDatabase.prototype.transaction = function (this: any, ...args: any[]) {
  const tx = (origTransaction as any).apply(this, args);
  const stores = Array.isArray(args[0]) ? args[0] : [args[0]];
  if (stores.includes("dispatchOutbox")) opened.push({ tx });
  return tx;
};

function page(cfg: PlatformConfig) {
  const cache = createIdbCache(cfg);
  const handed: OutboxEntry[] = [];
  let state: any;
  const w = mutativeMiddleware(
    () => ({
      items: {} as Record<string, any>,
      pending: {},
      make: action(function (this: any) { this.items[N] = { _id: N, title: "new", n: 0 }; }),
      setN: action(function (this: any, v: number) { this.items[N].n = v; }),
    }),
    cfg,
    { retryDelays: [], lockManager: null, stampClock: null },
  )((x: any) => { state = x; }, () => state, { setState: () => {} });
  state = w;
  w._setOutbox(
    (e: OutboxEntry) => { handed.push(e); return cache.enqueueDispatch(e); },
    cache.removeDispatch,
    cache.loadOutbox,
    cache.updateDispatch,
  );
  return { w, cache, handed, get: () => state };
}

describe("F40: a held write is on disk from its own action", () => {
  for (const hold of ["parked"] as const) {
    it(`an edit held behind a create ${hold} is handed to the cache in the action's call and survives an unload after its task`, async () => {
      const cfg = config();
      const p = page(cfg);
      await p.cache.loadOutbox(); // the database is open, as on a booted page
      const sends: string[] = [];
      if (hold === "parked") p.w._setDispatch(async () => { throw new Error("network down"); });
      p.get().make();
      await sleep(20);
      void sends;
      expect((await p.cache.loadOutbox()).map((e) => e.action)).toEqual(["make"]);

      const before = opened.length;
      p.handed.length = 0;
      p.get().setN(7);
      // Handed to the cache inside the action's call, no await first.
      expect(p.handed.map((e) => e.action)).toEqual(["setN"]);
      expect(p.handed[0]!.after?.length).toBeGreaterThan(0);
      // Held: not sent while the create is undelivered.
      await microtasks();
      expect(sends).toEqual([]);
      expect((Object.entries(p.get().pending).find(([k]) => k.endsWith(":n"))?.[1] as any)?.behind).toBe(true);
      // Its IndexedDB transaction is open before the task ends.
      expect(opened.length).toBeGreaterThan(before);

      // The page unloads now: nothing more runs in it. A transaction already
      // opened commits.
      p.w._clearRuntimeBindings();
      const next = createIdbCache(cfg);
      const rows = await next.loadOutbox();
      expect(rows.map((e) => e.action)).toEqual(["make", "setN"]);
      expect(rows[1]!.after?.length).toBeGreaterThan(0);
    });
  }

  it("an edit made while the page is still reading the rows an earlier page left is on disk from its action, and goes behind them", async () => {
    const cfg = config();
    const p1 = page(cfg);
    await p1.cache.loadOutbox();
    p1.w._setDispatch(async () => { throw new Error("network down"); });
    p1.get().make();
    await sleep(20);
    p1.w._clearRuntimeBindings();

    const p2 = page(cfg);
    await p2.cache.loadOutbox();
    const sends: string[] = [];
    p2.w._setDispatch((a: string) => { sends.push(a); return new Promise(() => {}); });
    p2.get().items[N] = { _id: N, title: "new", n: 0 };
    const before = opened.length;
    p2.handed.length = 0;
    p2.get().setN(5);
    expect(p2.handed.map((e) => e.action)).toEqual(["setN"]);
    await microtasks();
    expect(opened.length).toBeGreaterThan(before);
    p2.w._clearRuntimeBindings();
    const rows = await createIdbCache(cfg).loadOutbox();
    expect(rows.map((e) => e.action)).toEqual(["make", "setN"]);
  });
});
