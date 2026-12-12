// F42: a lock from an earlier page that no outbox row carries is dropped by
// the first drain as orphaned: whether its write was delivered or refused is
// unknown here. Its value was laid over the row on load (F31), so dropping it
// must not leave that value standing as if the server held it: the row gets
// the server's newest value the lock saw, or, when it saw none, a version the
// next push replaces. Otherwise a later rollback restores the refused value,
// and a same-version push never repairs the cell.
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, sync, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const A = "a".repeat(32);
const KEY = `items:${A}:title`;
const CONFIG: PlatformConfig = {
  dbName: "orphan-lock-restore",
  dbVersion: 1,
  landLocksOnAck: false,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A page that boots with what an earlier page left: the row showing the
// earlier write, and that write's lock, which no outbox row carries.
function bootWithOrphan(seen?: unknown[]) {
  const platform = createLocalFirstStore<any>(CONFIG, () => ({
    items: {},
    pending: {},
    rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }));
  const store = platform.useStore;
  store.setState({
    items: { [A]: { _id: A, title: "k2", updated_at: 1 } },
    pending: { [KEY]: { type: "field", value: "k2", ts: 1, lock: "earlier.1", ...(seen ? { seen } : {}) } },
  } as any);
  const outbox = new Map<string, OutboxEntry>();
  store.getState()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)),
  );
  return store;
}

describe("F42: an orphaned lock dropped at the first drain leaves the server's value", () => {
  it("a lock that saw the server's value: the row shows that value", async () => {
    const store = bootWithOrphan(["c"]);
    store.getState()._setDispatch(async () => ({}));
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("c");
  });

  it("a lock that saw nothing: the next push of the same version repairs the cell", async () => {
    const store = bootWithOrphan();
    store.getState()._setDispatch(async () => ({}));
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    store.getState().syncItems([{ _id: A, title: "c", updated_at: 1 }]);
    expect(store.getState().items[A].title).toBe("c");
  });

  it("a later write refused rolls back to the server's value, not the orphan's", async () => {
    const store = bootWithOrphan(["c"]);
    store.getState()._setDispatch(async () => { throw new Error("Uncaught Error: refused"); });
    await sleep(20);
    store.getState().rename(A, "z");
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("c");
  });
});
