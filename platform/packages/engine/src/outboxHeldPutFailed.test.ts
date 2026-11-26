// A write held behind an older unanswered row waits only while its own outbox
// row is durable. When its put fails (quota, a browser that keeps no storage)
// it goes out at once, as main sends every write: held, it would live only in
// this page's memory and die with it (soak mid-idbf 280, 629, 659).
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, sync, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const B = "b".repeat(32);
const C = "c".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "held-put-failed",
  dbVersion: 1,
  landLocksOnAck: false,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
} as unknown as PlatformConfig;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A page booting on an outbox a dead page left: a row at the front whose send
// never gets an answer (every drain stalls on it), then that page's real write
// of B's title, parked behind it. A new write of B's title is held behind that row.
async function heldWrite(putFails: boolean) {
  const t0 = Date.now() - 2000;
  const outbox = new Map<string, OutboxEntry>([
    ["front-1", { id: "front-1", action: "retitle", args: [C, "f"], ts: t0, owner: "dead", patches: { item_rows: { [C]: { title: "f" } } } } as any],
    ["other-1", { id: "other-1", action: "retitle", args: [B, "s"], ts: t0 + 1, owner: "dead", patches: { item_rows: { [B]: { title: "s" } } }, locks: [{ key: `items:${B}:title`, storeKey: "items", recordId: B, field: "title", value: "s", lock: "dead.1" }] } as any],
  ]);
  const platform = createLocalFirstStore<any>(CONFIG, () => ({
    items: {},
    pending: {},
    retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    push: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }), { retryDelays: [], lockManager: null, stampClock: null });
  const store = platform.useStore;
  store.getState()._setOutbox(
    async (e: OutboxEntry) => {
      if (putFails && e.args?.[1] === "z") throw new Error("QuotaExceededError");
      outbox.set(e.id, structuredClone(e));
    },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
  );
  await sleep(5);
  store.getState().push([{ _id: B, title: "s", updated_at: 1 }, { _id: C, title: "c", updated_at: 1 }]);
  const sent: string[] = [];
  store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => {
    if (grouped?.item_rows?.[C]) return new Promise(() => {});
    if (grouped?.item_rows?.[B]) sent.push(grouped.item_rows[B].title);
    return null;
  });
  await sleep(40);
  store.getState().retitle(B, "z");
  await sleep(40);
  return sent;
}

describe("a held write whose outbox put fails (RC27)", () => {
  it("stays held behind the older row when its put commits", async () => {
    expect(await heldWrite(false)).toEqual([]);
  });

  it("is sent at once when its put fails, rather than kept only in memory", async () => {
    expect(await heldWrite(true)).toEqual(["z"]);
  });
});

// Sent early, a write supersedes the older rows of its cells at once, as its
// ack would: if its page dies before the ack, a later drain must not land
// their older values over it (idbf promote-km 326: an undo sent early, then
// the older held setTags landing after it).
describe("a write sent early because its put failed (RC27)", () => {
  it("takes its cells off the older rows on disk, so a later drain never lands their older values over it", async () => {
    const t0 = Date.now() - 2000;
    const outbox = new Map<string, OutboxEntry>([
      ["front-1", { id: "front-1", action: "retitle", args: [C, "f"], ts: t0, owner: "dead", patches: { item_rows: { [C]: { title: "f" } } } } as any],
      ["other-1", { id: "other-1", action: "retitle", args: [B, "s"], ts: t0 + 1, owner: "dead", patches: { item_rows: { [B]: { title: "s" } } }, locks: [{ key: `items:${B}:title`, storeKey: "items", recordId: B, field: "title", value: "s", lock: "dead.1" }] } as any],
    ]);
    const server = { title: "s" };
    const make = () => {
      const platform = createLocalFirstStore<any>(CONFIG, () => ({
        items: {},
        pending: {},
        retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
        push: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
      }), { retryDelays: [], lockManager: null, stampClock: null });
      const store = platform.useStore;
      store.getState()._setOutbox(
        async (e: OutboxEntry) => {
          if (e.args?.[1] === "z") throw new Error("QuotaExceededError");
          outbox.set(e.id, structuredClone(e));
        },
        async (id: string) => { outbox.delete(id); },
        async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
        (async (id: string, fn: (e: OutboxEntry) => OutboxEntry | undefined) => { const e = outbox.get(id); const n = e && fn(structuredClone(e)); if (n) outbox.set(id, structuredClone(n)); }) as any,
      );
      return store;
    };
    // Page 1: the front row hangs, so the dead page's write of B stays parked.
    const p1 = make();
    await sleep(5);
    p1.getState().push([{ _id: B, title: "s", updated_at: 1 }, { _id: C, title: "c", updated_at: 1 }]);
    p1.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => {
      if (grouped?.item_rows?.[C]) return new Promise(() => {});
      const t = grouped?.item_rows?.[B]?.title;
      // The server applies the early send; its answer never reaches this page.
      if (t !== undefined) { server.title = t; return new Promise(() => {}); }
      return null;
    });
    await sleep(40);
    p1.getState().retitle(B, "y"); // durable, held behind the dead page's row
    await sleep(20);
    p1.getState().retitle(B, "z"); // its put fails: sent early, never acked
    await sleep(40);
    expect(server.title).toBe("z");
    // Page 1 dies. Page 2 drains everything, every send answered.
    p1.getState()._clearRuntimeBindings();
    const p2 = make();
    p2.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => {
      const t = grouped?.item_rows?.[B]?.title;
      if (t !== undefined) server.title = t;
      return null;
    });
    await sleep(60);
    expect(server.title).toBe("z");
  });
});
