// The same-value watcher (watchFieldWrites) wraps an action's draft. A Map,
// Set or Date in state is a value, not a record: an action must reach the
// object itself, since Set and Map methods refuse a wrapper as their receiver
// (codecast's inbox state holds `moving: Set<string>` since main #193; RC29
// port: "Set operation called on non-Set object").
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, type PlatformConfig } from "./index";

const A = "a".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "watch-opaque",
  dbVersion: 1,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
} as unknown as PlatformConfig;

describe("an action's draft under the same-value watcher", () => {
  it("reaches a Set, a Map and a Date in state as themselves", () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: { [A]: { _id: A, title: "s" } },
      pending: {},
      moving: new Set<string>(["x"]),
      byId: new Map<string, number>([["k", 1]]),
      at: new Date(0),
      touch: action(function (this: any) {
        this.items[A].title = "t";
        if (this.moving.has("x")) this.moving.add("y");
        this.byId.set("k", (this.byId.get("k") ?? 0) + 1);
        this.seen = this.at.getTime();
      }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.getState().touch();
    const s = store.getState();
    expect([...s.moving]).toEqual(["x", "y"]);
    expect(s.byId.get("k")).toBe(2);
    expect(s.seen).toBe(0);
    expect(s.items[A].title).toBe("t");
  });

  it("still sees a whole new Map, Set or Date assigned to a record's field as a write of that field", async () => {
    const sent: any[] = [];
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: { [A]: { _id: A, title: "s", when: new Date(0), tags: new Set<string>(), meta: new Map<string, number>() } },
      pending: {},
      assign: action(function (this: any) {
        this.items[A].when = new Date(5);
        this.items[A].tags = new Set(["a"]);
        this.items[A].meta = new Map([["k", 1]]);
      }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => { sent.push(grouped); return null; });
    store.getState().assign();
    await new Promise((r) => setTimeout(r, 10));
    const s = store.getState();
    // Each assigned field is a write: it plants its lock and goes out in the send's patch.
    for (const f of ["when", "tags", "meta"]) expect(s.pending[`items:${A}:${f}`]?.type).toBe("field");
    expect(Object.keys(sent[0]?.item_rows?.[A] ?? {}).sort()).toEqual(["meta", "tags", "when"]);
    expect(s.items[A].when.getTime()).toBe(5);
    expect([...s.items[A].tags]).toEqual(["a"]);
    expect(s.items[A].meta.get("k")).toBe(1);
  });
});

