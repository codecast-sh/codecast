// Rows a page enqueues in one tick go to disk in one transaction, stamped as
// if put one after another (stampOutboxRows, F39), and a row's first put under
// an id this page minted is not looked up on disk.
import { describe, expect, it } from "bun:test";
import Dexie from "dexie";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createIdbCache } from "./idbCache";
import { action, mutativeMiddleware } from "./middleware";
import { tickBatched } from "./outboxBatchPut";
import { stampOutboxRow, stampOutboxRows, type OutboxStampAccess } from "./stampClock";
import type { OutboxEnqueueOptions, OutboxEntry, PlatformConfig } from "./types";

(Dexie as any).dependencies.indexedDB = new IDBFactory();
(Dexie as any).dependencies.IDBKeyRange = IDBKeyRange;

let n = 0;
const config = (): PlatformConfig => ({
  dbName: `batch-put-${n++}`,
  dbVersion: 1,
  registry: {
    items: { localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" }, persistence: { kind: "collection", key: "items" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: {},
}) as unknown as PlatformConfig;
const row = (id: string, ts: number): OutboxEntry => ({ id, ts, action: "a", args: [] } as unknown as OutboxEntry);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function disk(rows: number[], high?: number) {
  const s = { rows: [...rows], high, scans: 0, reads: 0, writes: 0 };
  const access: OutboxStampAccess = {
    stamps: async () => { s.scans++; return [...s.rows]; },
    high: { read: async () => { s.reads++; return s.high; }, write: async (ts) => { s.writes++; s.high = ts; } },
  };
  return { s, access };
}

describe("stampOutboxRows", () => {
  it("gives a batch the stamps stampOutboxRow gives its rows one after another", async () => {
    const now = Date.now();
    const cases: Array<{ rows: number[]; high?: number; items: Array<{ own: number; keep?: boolean }> }> = [
      { rows: [now - 10, now - 5], high: now - 5, items: [{ own: now - 20 }, { own: now - 20 }, { own: now }, { own: now - 20 }] },
      { rows: [now - 3, now - 9], items: [{ own: now - 20 }, { own: now - 20 }] },
      { rows: [], items: [{ own: now - 7 }, { own: now - 7 }, { own: now - 7 }] },
      { rows: [now - 10, now - 8], high: now - 8, items: [{ own: now - 9, keep: true }, { own: now - 10, keep: true }, { own: now - 30 }] },
      { rows: [now - 10], high: now - 10, items: [{ own: now - 30 }, { own: now - 9, keep: true }] },
    ];
    for (const c of cases) {
      const one = disk(c.rows, c.high);
      const seq: number[] = [];
      for (const x of c.items) { const ts = await stampOutboxRow(one.access, x.own, !!x.keep); one.s.rows.push(ts); seq.push(ts); }
      const all = disk(c.rows, c.high);
      expect(await stampOutboxRows(all.access, c.items)).toEqual(seq);
      expect(all.s.high).toBe(one.s.high);
    }
  });

  it("reads and writes the stamp row once, and scans at most once, for the lot", async () => {
    const now = Date.now();
    const d = disk([now - 10], now - 10);
    const out = await stampOutboxRows(d.access, Array.from({ length: 50 }, () => ({ own: now - 100 })));
    expect(out).toEqual(Array.from({ length: 50 }, (_, i) => now - 9 + i));
    expect([d.s.reads, d.s.writes, d.s.scans]).toEqual([1, 1, 0]);
    const k = disk([now - 10], now - 10);
    await stampOutboxRows(k.access, [{ own: now - 30, keep: true }, { own: now - 40, keep: true }, { own: now - 50 }]);
    expect([k.s.reads, k.s.writes, k.s.scans]).toEqual([1, 1, 1]);
  });

  it("a row already on disk keeps its stamp and leaves the stamp row alone", async () => {
    const d = disk([5], 5);
    expect(await stampOutboxRows(d.access, [{ own: 900, existing: true }])).toEqual([900]);
    expect([d.s.reads, d.s.writes, d.s.high]).toEqual([0, 0, 5]);
  });

  it("a row put again in a batch moves off a stamp minted earlier in it", async () => {
    const now = Date.now();
    const d = disk([now - 10], now - 10);
    const [a, b] = await stampOutboxRows(d.access, [{ own: now - 20 }, { own: now - 9, keep: true }]);
    expect(a).toBe(now - 9);
    expect(b).toBeGreaterThan(now - 9);
    expect(new Set([a, b]).size).toBe(2);
  });
});

describe("tickBatched", () => {
  it("hands one tick's calls to one run, and a failed run rejects each", async () => {
    const runs: number[][] = [];
    const f = tickBatched(async (xs: number[]) => { runs.push(xs); if (xs.includes(-1)) throw new Error("boom"); return xs.map((x) => x * 2); });
    expect(await Promise.all([f(1), f(2), f(3)])).toEqual([2, 4, 6]);
    expect(await f(4)).toBe(8);
    const failed = await Promise.allSettled([f(5), f(-1)]);
    expect(failed.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(runs).toEqual([[1, 2, 3], [4], [5, -1]]);
  });
});

describe("the cache puts one tick's rows in one transaction", () => {
  it("stamps them in call order, each promise its own stamp, on disk in that order", async () => {
    const c = createIdbCache(config());
    await c.loadOutbox();
    const now = Date.now();
    const stamps = await Promise.all(Array.from({ length: 30 }, (_, i) => c.enqueueDispatch(row(`b${i}`, now - 1000), { fresh: true })));
    expect(stamps).toEqual(Array.from({ length: 30 }, (_, i) => now - 1000 + i));
    expect((await c.loadOutbox()).map((r) => r.id)).toEqual(Array.from({ length: 30 }, (_, i) => `b${i}`));
  });

  it("a row already on disk keeps its stamp; a row put twice in a tick is stored once", async () => {
    const c = createIdbCache(config());
    await c.loadOutbox();
    const now = Date.now();
    await c.enqueueDispatch(row("old", now - 50));
    const [a, b, d] = await Promise.all([
      c.enqueueDispatch(row("old", now - 50)),
      c.enqueueDispatch(row("new", now - 60), { fresh: true }),
      c.enqueueDispatch(row("new", now - 60), { keepStamp: true }),
    ]);
    expect(a).toBe(now - 50);
    expect(b).toBe(now - 49);
    expect(d).toBe(now - 60);
    expect((await c.loadOutbox()).map((r) => r.id).sort()).toEqual(["new", "old"]);
  });

  it("two windows' batches on one database never share a stamp", async () => {
    const cfg = config();
    const w1 = createIdbCache(cfg);
    const w2 = createIdbCache(cfg);
    await Promise.all([w1.loadOutbox(), w2.loadOutbox()]);
    const now = Date.now();
    const out = await Promise.all([
      ...Array.from({ length: 20 }, (_, i) => w1.enqueueDispatch(row(`x${i}`, now - 500), { fresh: true })),
      ...Array.from({ length: 20 }, (_, i) => w2.enqueueDispatch(row(`y${i}`, now - 500), { fresh: true })),
    ]);
    expect(new Set(out).size).toBe(40);
    expect((await w1.loadOutbox()).length).toBe(40);
  });
});

describe("the engine marks only a minted id's first put fresh", () => {
  it("a write's first put is fresh, a put again keeps its stamp", async () => {
    const cfg = config();
    const cache = createIdbCache(cfg);
    const puts: Array<{ id: string; fresh: boolean; keep: boolean }> = [];
    const fail = new Set<string>();
    let state: any;
    const w = mutativeMiddleware(
      () => ({
        items: { a: { _id: "a", title: "c" } } as Record<string, any>,
        pending: {},
        retitle: action(function (this: any, title: string) { this.items.a.title = title; }),
      }),
      cfg,
      { retryDelays: [], lockManager: null, stampClock: null },
    )((x: any) => { state = x; }, () => state, { setState: () => {} });
    state = w;
    w._setOutbox(
      async (e: OutboxEntry, o?: OutboxEnqueueOptions) => {
        puts.push({ id: e.id, fresh: !!o?.fresh, keep: !!o?.keepStamp });
        if (e.action === "retitle" && fail.size === 0) { fail.add(e.id); throw new Error("injected UnknownError"); }
        return cache.enqueueDispatch(e, o);
      },
      cache.removeDispatch,
      cache.loadOutbox,
      cache.updateDispatch,
    );
    await cache.loadOutbox();
    state.retitle("one");
    state.retitle("two");
    await sleep(400);
    const [first, second] = [...new Set(puts.map((p) => p.id))];
    expect(puts.filter((p) => p.id === first).map((p) => [p.fresh, p.keep])).toEqual([[true, false], [false, true]]);
    expect(puts.filter((p) => p.id === second).map((p) => [p.fresh, p.keep])).toEqual([[true, false]]);
    expect((await cache.loadOutbox()).map((r) => r.id)).toEqual([first, second]);
  });
});
