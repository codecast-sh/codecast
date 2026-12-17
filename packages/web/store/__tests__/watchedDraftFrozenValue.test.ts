// An action's draft is wrapped by the same-value watcher (watchFieldWrites in
// @platform/engine). A frozen object reached through it (a synced row the
// store froze whole, or one an action assigned) has non-configurable,
// non-writable properties, and a Proxy's get trap must return such a
// property's own value. The watcher returned its wrapper instead, so reading a
// nested object of a frozen value threw "'get' on proxy: property … is a
// read-only and non-configurable data property" (ct-113698, prod stack
// applyWorkbench → evictFocusOutsideOrderInDraft → computeVisualOrder →
// current(draft)).
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, type PlatformConfig } from "@platform/engine";

const A = "a".repeat(32);
const CONFIG = {
  dbName: "watch-frozen",
  dbVersion: 1,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
} as unknown as PlatformConfig;

describe("an action's draft under the same-value watcher", () => {
  it("reads a nested object of a frozen value without breaking the Proxy invariant", () => {
    const inner = Object.freeze({ order: ["x"] });
    const frozen = Object.freeze({ inner });
    let read: unknown;
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: { [A]: { _id: A, title: "s" } },
      pending: {},
      layout: null,
      touch: action(function (this: any) {
        this.items[A].title = "t";
        this.layout = frozen;
        read = this.layout.inner.order[0];
      }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    expect(() => store.getState().touch()).not.toThrow();
    expect(read).toBe("x");
    expect(store.getState().layout.inner.order).toEqual(["x"]);
  });
});
