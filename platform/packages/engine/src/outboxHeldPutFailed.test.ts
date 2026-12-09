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
// never gets an answer, then that page's real write of B's title. With the front
// row on B too (another field), the drain stays serial on B and stalls on it, so
// the write of B's title stays parked and a new write of it is held behind it.
// With the front row on another record (C), the drain goes past it (RC36 (b)).
async function heldWrite(putFails: boolean, frontOn: "same" | "other" = "same") {
  const t0 = Date.now() - 2000;
  const front = frontOn === "same"
    ? { id: "front-1", action: "retitle", args: [B, "f"], ts: t0, owner: "dead", patches: { item_rows: { [B]: { note: "f" } } } }
    : { id: "front-1", action: "retitle", args: [C, "f"], ts: t0, owner: "dead", patches: { item_rows: { [C]: { title: "f" } } } };
  const outbox = new Map<string, OutboxEntry>([
    ["front-1", front as any],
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
    if (grouped?.item_rows?.[C] || grouped?.item_rows?.[B]?.note !== undefined) return new Promise(() => {});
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

  // RC36 (b): a front row on another record no longer stalls the drain, so the dead page's write of B goes out and
  // the new write follows it; it is never held.
  it("with the hung front row on another record, the parked write of B goes out and the new write follows it", async () => {
    expect(await heldWrite(false, "other")).toEqual(["s", "z"]);
  });

  it("with the hung front row on another record and a failed put, the new write still goes out after the parked one", async () => {
    expect(await heldWrite(true, "other")).toEqual(["s", "z"]);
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

// The accepted trade-off of that trim (RC36): when the write with no durable row never lands either, the older value
// it trimmed is not re-sent. The server keeps what it had, and the next page shows the server's value.
describe("a write sent with no durable row that never lands (RC36 trade-off)", () => {
  it("the older row is not re-sent, the server keeps its value, and the next page shows it", async () => {
    const outbox = new Map<string, OutboxEntry>();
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
    const p1 = make();
    await sleep(5);
    p1.getState().push([{ _id: B, title: "s", updated_at: 1 }]);
    // Every send is lost on the way: the server applies none and answers none.
    p1.getState()._setDispatch(async () => new Promise(() => {}));
    p1.getState().retitle(B, "y"); // durable, sent, never lands
    await sleep(20);
    p1.getState().retitle(B, "z"); // its put fails: sent with no row, never lands
    await sleep(40);
    p1.getState()._clearRuntimeBindings();
    const p2 = make();
    const sent: string[] = [];
    p2.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => {
      const t = grouped?.item_rows?.[B]?.title;
      if (t !== undefined) { sent.push(t); server.title = t; }
      return null;
    });
    p2.getState().push([{ _id: B, title: server.title, updated_at: 1 }]);
    await sleep(60);
    expect(sent).toEqual([]);
    expect(server.title).toBe("s");
    expect(p2.getState().items[B].title).toBe("s");
    expect(p2.getState().pending?.[`items:${B}:title`]).toBeUndefined();
  });
});
