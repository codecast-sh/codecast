// S1 (sweep 273): a relayed row holding another window's unconfirmed value is
// not the server's word. While it is applied the lock is held, and its record
// of server values comes back as it was. Two such relays applied in one tick
// must not let the second capture the first's record of the relayed value.
import { describe, expect, it } from "bun:test";
import { createLocalFirstStore, sync, type PlatformConfig } from "./index";

const A = "a".repeat(32);
const KEY = `items:${A}:title`;
const CONFIG: PlatformConfig = {
  dbName: "held-rows-seen",
  dbVersion: 1,
  landLocksOnAck: false,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
};
const microtasks = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

describe("S1: relayed rows of an unconfirmed peer value never enter a lock's seen record", () => {
  for (const n of [1, 2]) {
    it(`${n} relay${n > 1 ? "s" : ""} in one tick`, async () => {
      const platform = createLocalFirstStore<any>(CONFIG, () => ({
        items: {},
        pending: {},
        apply: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows, { isDelta: true, force: true }); }),
      }), { retryDelays: [], lockManager: null, stampClock: null });
      const store = platform.useStore;
      store.setState({
        items: { [A]: { _id: A, title: "k2", updated_at: 1 } },
        pending: { [KEY]: { type: "field", value: "k2", ts: 1, lock: "own.6", seen: ["s1"] } },
      } as any);
      for (let i = 0; i < n; i++) {
        const u = { key: "items", upserts: [{ _id: A, title: "z", updated_at: 2 + i }], held: { [A]: ["title"] } } as any;
        store.getState()._noteHeldRows([u]);
        store.getState().apply(u.upserts);
      }
      await microtasks();
      expect(store.getState().pending[KEY]?.seen).toEqual(["s1"]);
    });
  }
});
