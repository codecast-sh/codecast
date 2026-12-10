// A drain waiting on something that never comes back (a send stranded by a
// dispatch rotation, a retry timer that never fires) must not stop the next
// binding's drain: rows still go out on the next trigger.
import { describe, expect, it } from "bun:test";
import { action, mutativeMiddleware } from "./middleware";
import type { OutboxEntry, PlatformConfig } from "./types";

const R = "w".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "drain-wedge",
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

describe("a wedged drain does not stop the next one", () => {
  it("a send stranded by a dispatch rotation: the new binding's drain delivers the rows", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, []);
    p.w._setDispatch(async () => { throw new Error("network down"); });
    p.get().setN(1);
    await sleep(20);
    expect(outbox.size).toBe(1);
    // The drain's send goes on a socket that dies with the binding: it never answers.
    p.w._setDispatch(() => new Promise(() => {}));
    await sleep(20);
    const sent: string[] = [];
    p.w._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(50);
    expect(sent).toEqual(["setN"]);
    expect(outbox.size).toBe(0);
  });

  it("a retry timer that never fires: the next binding's drain delivers the rows", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox, [60_000]);
    p.w._setDispatch(async () => { throw new Error("network down"); });
    p.get().setN(2);
    await sleep(20);
    // Answered transient: the drain waits on a retry timer far past the test.
    p.w._setDispatch(async () => { throw new Error("Your request timed out"); });
    await sleep(20);
    const sent: string[] = [];
    p.w._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(50);
    expect(sent).toEqual(["setN"]);
    expect(outbox.size).toBe(0);
  });
});
