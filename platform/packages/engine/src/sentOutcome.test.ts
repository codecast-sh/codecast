// (A) as ruled (jx70wn8, RC30 (ii)): a newer write of a cell waits behind an
// older row of it unless the older row's send left and has no outcome yet. An
// attempt that ended in any error (server error, timeout, network failure)
// makes the row unsent again, here and on disk, so the newer write goes after
// its retry, live or by the drain of the page that adopts it.
import { describe, expect, it } from "bun:test";
import { action, mutativeMiddleware } from "./middleware";
import type { OutboxEntry, PlatformConfig } from "./types";

const R = "r".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "sent-outcome",
  dbVersion: 1,
  registry: {
    items: { localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: {},
  },
  syncRegistry: {},
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function page(outbox: Map<string, OutboxEntry>, retryDelays: number[]) {
  let state: any;
  const w = mutativeMiddleware(
    () => ({
      items: { [R]: { _id: R, n: 0 } } as Record<string, any>,
      pending: {},
      setN: action(function (this: any, v: number) { this.items[R].n = v; }),
    }),
    CONFIG,
    { retryDelays, lockManager: null, stampClock: null },
  )((x: any) => { state = x; }, () => state, { setState: () => {} });
  state = w;
  w._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); },
  );
  return { w, get: () => state };
}

describe("an older send that ended in an error holds the newer write of its cell", () => {
  it("the older send times out: the newer write waits, and the retry lands both in order", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, [30]);
    const arrived: number[] = [];
    let first = true;
    p.w._setDispatch(async (_a: string, _args: any, patches: any) => {
      const n = patches?.item_rows?.[R]?.n;
      if (first && n === 1) { first = false; throw new Error("Your request timed out"); }
      arrived.push(n);
      return {};
    });
    p.get().setN(1);
    await sleep(10);
    // The first attempt errored; its retry is 30 ms away. The newer write is made now.
    p.get().setN(2);
    await sleep(10);
    expect(arrived).toEqual([]);
    await sleep(120);
    expect(arrived).toEqual([1, 2]);
    expect(outbox.size).toBe(0);
  });

  it("the older send errors in a page that then dies: the adopting drain sends both in order", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p1 = page(outbox, []);
    p1.w._setDispatch(async () => { throw new Error("network down"); });
    p1.get().setN(1);
    await sleep(20);
    p1.get().setN(2);
    await sleep(20);
    const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts);
    expect(rows.length).toBe(2);
    // The errored row is unsent again on disk, so a page that reads the outbox holds behind it.
    expect(rows[0]!.sentAt).toBeUndefined();
    p1.w._clearRuntimeBindings();
    const p2 = page(outbox, []);
    const arrived: number[] = [];
    p2.w._setDispatch(async (_a: string, _args: any, patches: any) => { arrived.push(patches?.item_rows?.[R]?.n); return {}; });
    await sleep(80);
    expect(arrived.filter((n) => n !== undefined)).toEqual([1, 2]);
    expect(outbox.size).toBe(0);
  });

  it("a row this bundle cannot send (a newer build's) holds nothing: the newer write goes out, and the row stays for its build", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const ts = Date.now() - 1000;
    outbox.set("newer-build", {
      id: "newer-build", action: "setN", args: [9], ts, owner: "newer-page", operationSchemaVersion: 99,
      patches: { item_rows: { [R]: { n: 9 } } },
      locks: [{ key: `items:${R}:n`, storeKey: "items", recordId: R, field: "n", value: 9, ts, lock: "newer.1", prior: 0, hadPrior: true }],
    } as any);
    const p = page(outbox, []);
    const arrived: number[] = [];
    p.w._setDispatch(async (_a: string, _args: any, patches: any) => { arrived.push(patches?.item_rows?.[R]?.n); return {}; });
    await sleep(20);
    p.get().setN(5);
    await sleep(60);
    expect(arrived).toEqual([5]);
    expect([...outbox.keys()]).toEqual(["newer-build"]);
  });
});
