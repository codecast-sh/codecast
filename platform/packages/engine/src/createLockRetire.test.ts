// note/tag 18: under landLocksOnAck false (an app that retires field locks by
// its own acknowledgement record), an acknowledged create's include lock still
// lands: the server took the create, so a complete answer that lacks the row
// (another window deleted it) removes it, as for any landed create. Field
// locks keep the app's rule (F34).
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, sync, type PlatformConfig } from "./index";

const A = "c".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "create-lock-retire",
  dbVersion: 1,
  landLocksOnAck: false,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: {} },
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("an acknowledged create's include lock lands under landLocksOnAck false", () => {
  it("a complete answer without the row (deleted elsewhere) removes it and its lock", async () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      create: action(function (this: any, id: string) { this.items[id] = { _id: id, title: "c" }; }),
      syncAll: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows, { isDelta: false }); }),
    }));
    const store = platform.useStore;
    store.getState()._setDispatch(async () => ({}));
    store.getState().create(A);
    await sleep(20);
    store.getState().syncAll([]);
    expect(store.getState().items[A]).toBeUndefined();
    expect(store.getState().pending[`items:${A}`]).toBeUndefined();
  });

  it("before its acknowledgement the create's row survives a complete answer without it", async () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      create: action(function (this: any, id: string) { this.items[id] = { _id: id, title: "c" }; }),
      syncAll: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows, { isDelta: false }); }),
    }));
    const store = platform.useStore;
    store.getState()._setDispatch(() => new Promise(() => {}));
    store.getState().create(A);
    await sleep(20);
    store.getState().syncAll([]);
    expect(store.getState().items[A]).toBeDefined();
  });
});
