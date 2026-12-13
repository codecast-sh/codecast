// RC23 ruling B: a forced (same-value) cell is a durable write that plants no
// lock. A dead page's forced row must never be replayed over a newer write of
// its cell. Main makes no write of a same-value edit, so it has no such row.
// Two routes close it: the newer write's ack-time trim of older rows on disk
// (trimOlderRows), and, for a forced row whose put commits only after that
// trim read the outbox, the forced row's own commit, which takes off any
// forced cell a newer write (known by replication) already writes.
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, sync, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const A = "a".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "forced-residual",
  dbVersion: 1,
  landLocksOnAck: false,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
} as unknown as PlatformConfig;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// One origin's outbox, shared by every page, with an atomic update.
function sharedOutbox() {
  const rows = new Map<string, OutboxEntry>();
  const puts: OutboxEntry[] = [];
  return {
    rows,
    puts,
    remove: async (id: string) => { rows.delete(id); },
    load: async () => [...rows.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    update: async (id: string, fn: (e: OutboxEntry) => OutboxEntry | undefined) => {
      const e = rows.get(id);
      if (!e) return;
      const next = fn(structuredClone(e));
      if (next) rows.set(id, structuredClone(next));
    },
  };
}

// The server: applies each send's title in arrival order.
const server = { title: "s" };
const dispatch = async (_a: string, _args: any, grouped: any) => {
  const t = grouped?.item_rows?.[A]?.title;
  if (t !== undefined) server.title = t;
  return null;
};

function page(outbox: ReturnType<typeof sharedOutbox>, opts: { gate?: Promise<void>; online?: boolean } = {}) {
  const platform = createLocalFirstStore<any>(CONFIG, () => ({
    items: {},
    pending: {},
    retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    push: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }), { retryDelays: [], lockManager: null, stampClock: null });
  const store = platform.useStore;
  store.getState()._setOutbox(
    async (e: OutboxEntry) => { await opts.gate; outbox.puts.push(structuredClone(e)); outbox.rows.set(e.id, structuredClone(e)); },
    outbox.remove,
    outbox.load,
    outbox.update as any,
  );
  store.getState()._setDispatch(opts.online ? dispatch : async () => { throw new Error("offline"); });
  return store;
}

describe("a forced row of a dead page (RC23 B residual)", () => {
  it("whose disk write commits before a newer write is delivered is trimmed by that delivery: the newer value stays", async () => {
    server.title = "s";
    const outbox = sharedOutbox();
    // Page 1, offline, shows a cached value no push confirmed; the user sets it again: forced.
    const p1 = page(outbox);
    await sleep(5);
    p1.setState({ items: { [A]: { _id: A, title: "x", updated_at: 1 } }, pending: {} } as any);
    p1.getState().retitle(A, "x");
    await sleep(10);
    expect([...outbox.rows.values()].some((e) => (e.patches as any)?.item_rows?.[A]?.title === "x")).toBe(true);
    // Page 1 dies. Page 2 writes a newer value, delivered, after a push of the row.
    const p2 = page(outbox, { online: true });
    await sleep(20);
    p2.getState().push([{ _id: A, title: server.title, updated_at: 2 }]);
    p2.getState().retitle(A, "z");
    await sleep(30);
    // A later page drains whatever is left.
    page(outbox, { online: true });
    await sleep(30);
    expect(server.title).toBe("z");
  });

  it("whose disk write commits after a newer write was delivered and left disk is trimmed by its own commit: the newer value stays", async () => {
    server.title = "s";
    const outbox = sharedOutbox();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const p1 = page(outbox, { gate });
    await sleep(5);
    p1.setState({ items: { [A]: { _id: A, title: "x", updated_at: 1 } }, pending: {} } as any);
    p1.getState().retitle(A, "x");
    await sleep(10);
    // Page 2's newer write is delivered and leaves disk while page 1's put is still pending.
    const p2 = page(outbox, { online: true });
    await sleep(5);
    p2.getState().push([{ _id: A, title: server.title, updated_at: 2 }]);
    p2.getState().retitle(A, "z");
    await sleep(30);
    expect(server.title).toBe("z");
    expect([...outbox.rows.values()].length).toBe(0);
    // Page 2's write reached page 1 by replication when it was made, with its stamp.
    const z = outbox.puts.find((e) => (e.patches as any)?.item_rows?.[A]?.title === "z")!;
    const zw = { key: "items", upserts: [{ _id: A, title: "z", updated_at: 2 }], fields: { [A]: { title: "z" } }, ts: z.ts };
    p1.getState()._applyReplicatedFields(zw);
    p1.getState()._notePeerWrite([zw], true);
    // Page 1's put commits, then page 1 dies; a later page drains it.
    release();
    await sleep(20);
    expect([...outbox.rows.values()].some((e) => (e.patches as any)?.item_rows?.[A]?.title === "x")).toBe(false);
    page(outbox, { online: true });
    await sleep(30);
    expect(server.title).toBe("z");
  });
});

// A follower's same-value edit (forced, or a no-op teed for ordering) names
// its cell with no lock. The host takes the value but holds no mirror of it:
// a mirror with no lock id and no ack never retires (F23 seed 63, seed 6).
describe("a host applying a follower's write (RC23)", () => {
  const host = () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      push: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "s", updated_at: 1 } }, pending: {} } as any);
    return store;
  };
  const KEY = `items:${A}:title`;

  it("holds no mirror of a cell the follower wrote with no lock", () => {
    const h = host();
    h.getState()._applyReplicatedFields({ key: "items", fields: { [A]: { title: "x" } }, unlocked: { [A]: ["title"] }, ts: Date.now() });
    expect(h.getState().items[A].title).toBe("x");
    expect(h.getState().pending[KEY]).toBeUndefined();
  });

  it("leaves a lock it holds on the cell as it is", () => {
    const h = host();
    h.setState({ ...h.getState(), items: { [A]: { _id: A, title: "x", updated_at: 1 } }, pending: { [KEY]: { type: "field", value: "x", ts: 1, lock: "dead.3" } } } as any);
    h.getState()._applyReplicatedFields({ key: "items", fields: { [A]: { title: "x" } }, unlocked: { [A]: ["title"] }, ts: Date.now() });
    expect(h.getState().pending[KEY]?.lock).toBe("dead.3");
  });

  it("never turns a held lock into a mirror with no lock id (a follower that names none)", () => {
    const h = host();
    h.setState({ ...h.getState(), items: { [A]: { _id: A, title: "x", updated_at: 1 } }, pending: { [KEY]: { type: "field", value: "x", ts: 1, lock: "dead.3" } } } as any);
    h.getState()._applyReplicatedFields({ key: "items", fields: { [A]: { title: "x" } }, ts: Date.now() });
    const e = h.getState().pending[KEY];
    expect(e?.mirror).toBe(true);
    expect(e?.lock).toBe("dead.3");
  });
});

// Mid-noupd 254: another window's same-value write (no lock) restating the
// value this window's pending write holds leaves that write's lock in place.
// Landing it left the cell unprotected, so a stale push showed the old value
// everywhere and a later edit back to it was dropped as a no-op.
describe("a peer's unlocked same-value write (mid-noupd 254)", () => {
  it("leaves this window's pending lock of the same value in place", async () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "s", updated_at: 1 } }, pending: {} } as any);
    const outbox = sharedOutbox();
    store.getState()._setOutbox(async (e: OutboxEntry) => { outbox.rows.set(e.id, structuredClone(e)); }, outbox.remove, outbox.load, outbox.update as any);
    // Offline: the write parks, its lock held.
    store.getState()._setDispatch(async () => { throw new Error("offline"); });
    await sleep(5);
    store.getState().retitle(A, "x");
    await sleep(10);
    const KEY = `items:${A}:title`;
    const lock = store.getState().pending[KEY]?.lock;
    expect(lock).toBeDefined();
    const w = { key: "items", fields: { [A]: { title: "x" } }, unlocked: { [A]: ["title"] }, ts: Date.now() + 1000 };
    store.getState()._applyReplicatedFields(w);
    store.getState()._notePeerWrite([w], true);
    await sleep(10);
    const e = store.getState().pending[KEY];
    expect(e?.lock).toBe(lock);
    expect(e?.landed).toBeFalsy();
  });
});
