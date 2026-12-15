// A row put again after a failed put keeps the stamp it was written under
// (soak 138, 291). Minting it past the rows on disk, as a fresh row is, put it
// after this page's later writes: the later write's send then read the earlier
// one as newer, dropped its own cell, and the server kept the earlier value.
import { describe, expect, it } from "bun:test";
import Dexie from "dexie";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { createIdbCache } from "./idbCache";
import { action, mutativeMiddleware } from "./middleware";
import { keptOutboxStamp } from "./stampClock";
import type { OutboxEnqueueOptions, OutboxEntry, PlatformConfig } from "./types";

(Dexie as any).dependencies.indexedDB = new IDBFactory();
(Dexie as any).dependencies.IDBKeyRange = IDBKeyRange;

const A = "a".repeat(32);
const B = "b".repeat(32);
let n = 0;
const config = (): PlatformConfig => ({
  dbName: `retry-stamp-${n++}`,
  dbVersion: 1,
  registry: {
    items: { localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" }, persistence: { kind: "collection", key: "items" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: {},
}) as unknown as PlatformConfig;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The server: applies each send's row patches in arrival order.
function server() {
  const rows: Record<string, any> = { [A]: { title: "c" }, [B]: { title: "c" } };
  const dispatch = async (_action: string, _args: any, grouped: any) => {
    for (const [id, patch] of Object.entries<any>(grouped?.item_rows ?? {})) rows[id] = { ...rows[id], ...patch };
    return null;
  };
  return { rows, dispatch };
}

// A page on `cfg`'s database. `failFirstPut(action)`: that action's first
// outbox put fails without writing (`committed`: it writes, then reports the
// failure, as a TimeoutError after commit does).
function page(cfg: PlatformConfig, opts: { failFirstPut?: string; committed?: boolean } = {}) {
  const cache = createIdbCache(cfg);
  const puts: Array<{ action: string; keepStamp: boolean }> = [];
  const failed = new Set<string>();
  let state: any;
  const w = mutativeMiddleware(
    () => ({
      items: { [A]: { _id: A, title: "c" }, [B]: { _id: B, title: "c" } } as Record<string, any>,
      pending: {},
      retitleBoth: action(function (this: any, title: string) { this.items[A].title = title; this.items[B].title = title; }),
      retitle: action(function (this: any, title: string) { this.items[A].title = title; }),
    }),
    cfg,
    { retryDelays: [], lockManager: null, stampClock: null },
  )((x: any) => { state = x; }, () => state, { setState: () => {} });
  state = w;
  w._setOutbox(
    async (e: OutboxEntry, o?: OutboxEnqueueOptions) => {
      puts.push({ action: e.action, keepStamp: !!o?.keepStamp });
      if (e.action === opts.failFirstPut && !failed.has(e.id)) {
        failed.add(e.id);
        if (opts.committed) await cache.enqueueDispatch(e, o);
        throw new Error("injected UnknownError");
      }
      return cache.enqueueDispatch(e, o);
    },
    cache.removeDispatch,
    cache.loadOutbox,
    cache.updateDispatch,
  );
  return { w, cache, puts, get: () => state };
}

describe("a row put again keeps its stamp (soak 138)", () => {
  it("an edit made after a failed put reaches the server last, and the window shows it", async () => {
    const cfg = config();
    const p = page(cfg, { failFirstPut: "retitleBoth" });
    await p.cache.loadOutbox();
    // Offline: both writes park. The first one's put fails.
    p.get().retitleBoth("draft");
    await sleep(20);
    p.get().retitle("final");
    // The engine puts the failed row again (its first retry is 250 ms on).
    await sleep(400);
    const rows = await p.cache.loadOutbox();
    expect(rows.map((r) => r.action)).toEqual(["retitleBoth", "retitle"]);
    expect(p.puts.filter((x) => x.action === "retitleBoth").map((x) => x.keepStamp)).toEqual([false, true]);
    const s = server();
    p.get()._setDispatch(s.dispatch);
    p.get()._drainOutbox();
    await sleep(100);
    expect(s.rows[A].title).toBe("final");
    expect(s.rows[B].title).toBe("draft");
    expect(p.get().items[A].title).toBe("final");
  });

  it("a page killed after the failed row's second put commits sends both in write order after a reload", async () => {
    const cfg = config();
    const p = page(cfg, { failFirstPut: "retitleBoth" });
    await p.cache.loadOutbox();
    p.get().retitleBoth("draft");
    await sleep(20);
    p.get().retitle("final");
    await sleep(400);
    // The page dies here; a new one on the same database drains what is on disk.
    const next = page(cfg);
    const s = server();
    next.get()._setDispatch(s.dispatch);
    next.get()._drainOutbox();
    await sleep(150);
    expect(s.rows[A].title).toBe("final");
    expect(s.rows[B].title).toBe("draft");
  });

  it("a later write already on the wire when the failed row is put again keeps its stamp, and lands last", async () => {
    const cfg = config();
    const p = page(cfg, { failFirstPut: "retitleBoth" });
    await p.cache.loadOutbox();
    const s = server();
    const wire: Array<() => void> = [];
    // Online: the first send is answered at once; the later one waits on the wire.
    p.get()._setDispatch(async (a: string, args: any, grouped: any) => {
      if (a === "retitle") await new Promise<void>((r) => wire.push(r));
      return s.dispatch(a, args, grouped);
    });
    p.get().retitleBoth("draft");
    await sleep(20);
    p.get().retitle("final");
    await sleep(20);
    const before = (await p.cache.loadOutbox()).find((r) => r.action === "retitle")?.ts;
    await sleep(400);
    expect((await p.cache.loadOutbox()).find((r) => r.action === "retitle")?.ts).toBe(before);
    for (const r of wire) r();
    await sleep(50);
    expect(s.rows[A].title).toBe("final");
    expect(p.get().items[A].title).toBe("final");
  });

  it("a put that committed but reported a failure is put again under its stamp, as one row", async () => {
    const cfg = config();
    const p = page(cfg, { failFirstPut: "retitleBoth", committed: true });
    await p.cache.loadOutbox();
    p.get().retitleBoth("draft");
    await sleep(20);
    const first = (await p.cache.loadOutbox()).map((r) => [r.action, r.ts]);
    p.get().retitle("final");
    await sleep(400);
    const rows = await p.cache.loadOutbox();
    expect(rows.filter((r) => r.action === "retitleBoth").map((r) => r.ts)).toEqual([first[0][1]]);
    expect(rows.map((r) => r.action)).toEqual(["retitleBoth", "retitle"]);
  });
});

describe("keptOutboxStamp", () => {
  it("keeps a stamp no row on disk holds", () => {
    expect(keptOutboxStamp(316, [315, 317, 400])).toBe(316);
  });
  it("moves off a stamp another row holds, staying below the next one, with no whole number between them", () => {
    const ts = keptOutboxStamp(316, [316, 317]);
    expect(ts).toBeGreaterThan(316);
    expect(ts).toBeLessThan(317);
    expect([316, 317]).not.toContain(ts);
    // Again on that result: still unique, still below the next.
    const again = keptOutboxStamp(ts, [316, ts, 317]);
    expect(again).toBeGreaterThan(ts);
    expect(again).toBeLessThan(317);
  });
  it("the cache stores a re-put row whose stamp another window's row holds between that row and the next", async () => {
    const cfg = config();
    const cache = createIdbCache(cfg);
    await cache.loadOutbox();
    const row = (id: string, ts: number, owner: string): OutboxEntry => ({ id, action: "x", args: [], ts, owner } as any);
    await cache.enqueueDispatch(row("other-1", 316, "w2"));
    await cache.enqueueDispatch(row("other-2", 317, "w2"));
    const stored = await cache.enqueueDispatch(row("mine", 316, "w1"), { keepStamp: true });
    expect(stored).toBeGreaterThan(316);
    expect(stored).toBeLessThan(317);
    const order = (await cache.loadOutbox()).sort((a, b) => a.ts - b.ts).map((r) => r.id);
    expect(order).toEqual(["other-1", "mine", "other-2"]);
    // A fresh row still goes past every row on disk (F39).
    expect(await cache.enqueueDispatch(row("fresh", 300, "w1"))).toBe(318);
  });
});
