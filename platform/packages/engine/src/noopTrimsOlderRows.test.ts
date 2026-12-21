// A same-value edit that stays a no-op restates the server's value of its
// cell. That value has landed, so an older unsent row of the cell that this
// page never registered (a dead page's forced row written after this page
// booted) must not be sent over it later (nt fresh-km-pr 101171): the no-op
// takes the cell off such rows on disk, as an ack of a write of it would.
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, sync, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const B = "b".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "noop-trims",
  dbVersion: 1,
  landLocksOnAck: false,
  // Codecast's config (packages/web/store/mutativeMiddleware.ts): with forced
  // same-value writes on, the edit is sent and its ack trims the row, so the
  // no-op path this test guards would never run.
  forceSameValueWrites: false,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
} as unknown as PlatformConfig;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a same-value no-op edit (RC28)", () => {
  it("takes its cell off an older unsent row a dead page wrote after this page booted", async () => {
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
        async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
        async (id: string) => { outbox.delete(id); },
        async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
        (async (id: string, fn: (e: OutboxEntry) => OutboxEntry | undefined) => { const e = outbox.get(id); const n = e && fn(structuredClone(e)); if (n) outbox.set(id, structuredClone(n)); }) as any,
      );
      store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => {
        const t = grouped?.item_rows?.[B]?.title;
        if (t !== undefined) server.title = t;
        return null;
      });
      return store;
    };
    // This page boots on an empty outbox and has the server's word: "s".
    const p1 = make();
    await sleep(10);
    p1.getState().push([{ _id: B, title: "s", updated_at: 1 }]);
    await sleep(5);
    // A dead page's forced row of the cell lands on disk after that boot read, unsent.
    outbox.set("dead-1", { id: "dead-1", action: "retitle", args: [B, "x"], ts: Date.now() - 1000, owner: "dead", patches: { item_rows: { [B]: { title: "x" } } }, forced: [`item_rows\u0000${B}\u0000title`] } as any);
    // The user restates the server's value: a no-op.
    p1.getState().retitle(B, "s");
    await sleep(30);
    p1.getState()._clearRuntimeBindings();
    // A later page drains whatever is left.
    make();
    await sleep(60);
    expect(server.title).toBe("s");
  });
});
