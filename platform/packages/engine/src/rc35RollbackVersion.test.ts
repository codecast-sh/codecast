// RC34 soak 103794: an adopted, already-landed editMany was re-sent and refused. The rollback put the title back to
// the lock's base (what the server held when the write began) but kept the row's newer server updated_at, so the
// next push of the row at that version was skipped whole (syncEngine's all-sameVersion early return) and the stale
// title stayed on screen. A rollback to the base now drops the row's version fields, as unguessCells does (F42).
import { describe, expect, it } from "bun:test";
import { action, sync } from "./middleware";
import { createLocalFirstStore } from "./store";
import type { PlatformConfig } from "./types";

const ID = "k".repeat(32);
const KEY = `items:${ID}:title`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CONFIG: PlatformConfig = {
  dbName: "rollback-version",
  dbVersion: 1,
  landLocksOnAck: false,
  registry: { items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } }, pending: { persistence: { kind: "meta", key: "pending" } } },
  syncRegistry: { items: { isDelta: true } },
};

function store() {
  const built = createLocalFirstStore<any>(CONFIG, () => ({
    items: {},
    pending: {},
    rename: action(function (this: any, id: string, t: string) { this.items[id].title = t; }),
    push: sync(function (this: any, rows: any[]) { built.syncEngine.syncTable(this, "items", rows, { isDelta: true }); }),
  }), { retryDelays: [], lockManager: null, stampClock: null });
  const s = built.useStore;
  // The send is answered later, by `refuse`: a permanent refusal (the server threw).
  let refuse!: () => void;
  s.getState()._setDispatch(() => new Promise((_res, rej) => { refuse = () => rej(new Error("Uncaught Error: row not found")); }));
  return { s, refuse: () => refuse() };
}

describe("RC35: a refused write rolled back to its base drops the row's version (RC34 soak 103794)", () => {
  it("the row loses updated_at, and the next push at that version replaces the stale cell with the server's value", async () => {
    const { s, refuse } = store();
    s.getState().push([{ _id: ID, title: "s", updated_at: 1 }]);
    s.getState().rename(ID, "c");
    await sleep(5);
    expect(s.getState().pending[KEY]).toMatchObject({ value: "c", base: "s" });
    // The row already carries the server's newer version (as an adopted page's cached row does: the write landed
    // there, unseen here). No server value of the title has been seen since the write.
    s.setState({ items: { [ID]: { ...s.getState().items[ID], updated_at: 5 } } });
    refuse();
    await sleep(10);
    // Rolled back to the base, with no version left to claim the server's newer row.
    expect(s.getState().pending[KEY]).toBeUndefined();
    expect(s.getState().items[ID].title).toBe("s");
    expect(s.getState().items[ID].updated_at).toBeUndefined();
    expect(s.getState().items[ID].updatedAt).toBeUndefined();
    // The server's row at that version: the push replaces the cell.
    s.getState().push([{ _id: ID, title: "c", updated_at: 5 }]);
    expect(s.getState().items[ID].title).toBe("c");
    expect(s.getState().items[ID].updated_at).toBe(5);
  });

  it("a rollback that restores a server value seen since the write keeps the row's version", async () => {
    const { s, refuse } = store();
    s.getState().push([{ _id: ID, title: "s", updated_at: 1 }]);
    s.getState().rename(ID, "c");
    await sleep(5);
    // The server moves on while the lock holds the cell: the lock records the value it saw.
    s.getState().push([{ _id: ID, title: "t", updated_at: 2 }]);
    expect(s.getState().items[ID].title).toBe("c");
    expect(s.getState().pending[KEY]?.seen).toEqual(["t"]);
    refuse();
    await sleep(10);
    expect(s.getState().pending[KEY]).toBeUndefined();
    expect(s.getState().items[ID].title).toBe("t");
    expect(s.getState().items[ID].updated_at).toBe(2);
  });
});
