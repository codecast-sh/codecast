// RC45 soak mid-boot 23 7c.n (and 14 more): a window's drain asked which windows were alive, then read the outbox.
// A window that opened in between (its owner lock claimed, its rows written) was not in the answer, so its rows looked
// like a closed page's: the drain took its adoption lock and sent them, out of the order the live window keeps for
// them (a row ahead of the rows it is held behind). Liveness is now asked after each load of the outbox.
import { describe, expect, it } from "bun:test";
import { action, mutativeMiddleware, sync } from "./middleware";
import { createSyncEngine } from "./syncEngine";
import type { OutboxEntry, PlatformConfig } from "./types";

const R1 = "1".repeat(32);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CONFIG = {
  dbName: "owners-after-load",
  dbVersion: 1,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
  landLocksOnAck: false,
  forceSameValueWrites: false,
} as PlatformConfig;

// The windows of one origin: each owner lock stays held while its window lives.
function locks() {
  const held = new Set<string>();
  return {
    held,
    request: (name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
      if (opts?.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
      held.add(name);
      return Promise.resolve(cb({ name }));
    },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  };
}

// One window over the shared outbox. `readMs`: how long each outbox load takes.
function page(outbox: Map<string, OutboxEntry>, lockManager: ReturnType<typeof locks>, readMs = 0) {
  let state: any;
  const engine = createSyncEngine(CONFIG);
  const w = mutativeMiddleware(
    () => ({
      items: {} as Record<string, any>,
      pending: {} as Record<string, any>,
      setN: action(function (this: any, id: string, n: number) { this.items[id].n = n; }),
      push: sync(function (this: any, rows: any[]) { engine.syncTable(this, "items", rows, { isDelta: true }); }),
    }),
    CONFIG,
    { retryDelays: [], lockManager, stampClock: null },
  )((x: any) => { state = x; }, () => state, { setState: (p: any) => { state = { ...state, ...p }; } });
  state = w;
  w._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => {
      if (readMs) await sleep(readMs);
      return [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts);
    },
    async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); },
  );
  return { w, get s() { return state; } };
}

describe("a window that opens while another window's drain reads the outbox (RC45 soak mid-boot 23)", () => {
  it("keeps its rows: the reading window leaves them to it, and it sends them itself, in order", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const lm = locks();
    // The host's drain starts and asks which windows are alive; its read of the outbox takes a while.
    const host = page(outbox, lm, 30);
    host.s.push([{ _id: R1, n: 0, updated_at: 1 }]);
    const hostSent: unknown[][] = [];
    host.w._setDispatch((a: string, args: unknown[]) => { hostSent.push([a, ...args]); return Promise.resolve({}); });
    await sleep(5);
    // A new window opens inside that read and writes three values of one cell before it is online: on disk, its own.
    const late = page(outbox, lm);
    late.s.push([{ _id: R1, n: 0, updated_at: 1 }]);
    late.s.setN(R1, 2);
    late.s.setN(R1, 1);
    late.s.setN(R1, 0);
    await sleep(80);
    // The host's read returned the new window's rows: their owner is alive, so the host sends none of them.
    expect(hostSent).toEqual([]);
    expect([...outbox.values()].map((e) => e.args)).toEqual([[R1, 2], [R1, 1], [R1, 0]]);
    // A later pass of the host's leaves them too.
    host.s._drainOutbox();
    await sleep(40);
    expect(hostSent).toEqual([]);
    // Online, the new window sends its own rows in the order it made them, and the cell ends on its last value.
    const lateSent: unknown[][] = [];
    late.w._setDispatch((a: string, args: unknown[]) => { lateSent.push([a, ...args]); return Promise.resolve({}); });
    await sleep(60);
    expect(lateSent.map((c) => c[2])).toEqual([2, 1, 0]);
    expect(outbox.size).toBe(0);
  });
});
