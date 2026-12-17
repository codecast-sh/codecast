// A user's edit that matches the shown value is sent unless the shown value is
// the server's confirmed word (RC22 audit, soak 100230/377/101914): otherwise a
// newer write the display does not show (pending, adopted, relayed held, or a
// cached row no push has confirmed) can land over the user's intent.
import { describe, expect, it } from "bun:test";
import { current } from "mutative";
import { action, createLocalFirstStore, sync, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const A = "a".repeat(32);
const KEY = `items:${A}:title`;
const CONFIG: PlatformConfig = {
  dbName: "same-value",
  dbVersion: 1,
  landLocksOnAck: false,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
} as unknown as PlatformConfig;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// A page reads the outbox at boot; its edits wait for that read here.
const booted = async <T,>(p: T): Promise<T> => { await sleep(5); return p; };

function page(seed?: ReadonlyMap<string, OutboxEntry>, opts: { dispatch?: boolean; force?: boolean } = {}) {
  const platform = createLocalFirstStore<any>(opts.force === false ? { ...CONFIG, forceSameValueWrites: false } : CONFIG, () => ({
    items: {},
    pending: {},
    retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    replace: action(function (this: any, id: string, title: string) { this.items[id] = { ...this.items[id], title }; }),
    push: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }), { retryDelays: [], lockManager: null, stampClock: null });
  const store = platform.useStore;
  const outbox = new Map<string, OutboxEntry>(seed);
  store.getState()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
  );
  const sent: Array<{ action: string; title?: string }> = [];
  if (opts.dispatch !== false) store.getState()._setDispatch(async (a: string, _args: any, grouped: any) => { sent.push({ action: a, title: grouped?.item_rows?.[A]?.title }); return null; });
  return { store, outbox, sent };
}

describe("a same-value edit (RC22 same-value intent)", () => {
  // Rule (b) (jx70wn8, RC30; soak 104427): the user wrote the value again, so it is their intent even where the page
  // shows the server's word. It goes out as a forced cell, which plants no lock, so the user's later write wins over
  // another device's change the page has not seen yet, as it does on main.
  it("of a row the server has pushed, with nothing pending on the cell, is sent as a forced cell and plants no lock", async () => {
    const { store, sent } = await booted(page());
    store.getState().push([{ _id: A, title: "x", updated_at: 1 }]);
    store.getState().retitle(A, "x");
    await sleep(10);
    expect(sent.filter((s) => s.title !== undefined)).toEqual([{ action: "retitle", title: "x" }]);
    expect(store.getState().pending[KEY]).toBeUndefined();
  });

  it("with forceSameValueWrites false (the RC22 fallback), of a row the server has pushed is a no-op", async () => {
    const { store, sent } = await booted(page(undefined, { force: false }));
    store.getState().push([{ _id: A, title: "x", updated_at: 1 }]);
    store.getState().retitle(A, "x");
    await sleep(10);
    // The action still goes out (its call), carrying no write of the cell.
    expect(sent.filter((s) => s.title !== undefined)).toEqual([]);
    expect(store.getState().pending[KEY]).toBeUndefined();
  });

  it("of a row the action creates is never forced: a create's fields go out as its row, not as forced cells", async () => {
    const { store, outbox } = await booted(page(undefined, { dispatch: false }));
    store.getState().replace("n".repeat(32), "x");
    await sleep(10);
    const row = [...outbox.values()][0]!;
    expect(row.forced ?? []).toEqual([]);
  });

  it("of a row shown only from the cache (no push since boot) is sent", async () => {
    const { store, sent } = await booted(page());
    store.setState({ items: { [A]: { _id: A, title: "x", updated_at: 1 } }, pending: {} } as any);
    store.getState().retitle(A, "x");
    await sleep(10);
    expect(sent.filter((s) => s.title !== undefined)).toEqual([{ action: "retitle", title: "x" }]);
  });

  it("of a cell under another page's lock is sent, and the next push's echo lands it", async () => {
    const { store, sent } = await booted(page());
    store.getState().push([{ _id: A, title: "s", updated_at: 1 }]);
    // A dead page's lock came with the cache: the cell shows its value, not the server's.
    store.setState({ ...store.getState(), items: { [A]: { _id: A, title: "x", updated_at: 1 } }, pending: { [KEY]: { type: "field", value: "x", ts: 1, lock: "dead.1", base: "s" } } } as any);
    store.getState().retitle(A, "x");
    await sleep(10);
    expect(sent.filter((s) => s.title !== undefined)).toEqual([{ action: "retitle", title: "x" }]);
    const lock = store.getState().pending[KEY]?.lock;
    expect(lock).not.toBe("dead.1");
    // The echo of the value it wrote retires the lock: nothing loops.
    store.getState().push([{ _id: A, title: "x", updated_at: 2 }]);
    await sleep(10);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(sent.filter((s) => s.title !== undefined).length).toBe(1);
  });

  it("of a row a host relayed as unconfirmed in its page is sent, until a relay confirms it", async () => {
    const { store, sent } = await booted(page());
    store.getState().push([{ _id: A, title: "x", updated_at: 1 }]);
    store.getState()._noteRelayedRows([{ key: "items", upserts: [{ _id: A, title: "x", updated_at: 1 }], unconfirmed: [A] } as any]);
    store.getState().retitle(A, "x");
    await sleep(10);
    expect(sent.filter((s) => s.title !== undefined).map((s) => s.title)).toEqual(["x"]);
    store.getState().push([{ _id: A, title: "x", updated_at: 2 }]);
    store.getState()._noteRelayedRows([{ key: "items", upserts: [{ _id: A, title: "x", updated_at: 2 }] } as any]);
    await sleep(10);
    store.getState().retitle(A, "x");
    await sleep(10);
    // Confirmed now, and still the user's write: sent again as a forced cell (rule (b)).
    expect(sent.filter((s) => s.title !== undefined).length).toBe(2);
    expect(store.getState().pending[KEY]).toBeUndefined();
  });

  it("of a cell an undelivered row on disk writes (an earlier page's, registered by a drain) is sent", async () => {
    const { store, outbox, sent } = await booted(page());
    store.getState().push([{ _id: A, title: "x", updated_at: 1 }]);
    // An earlier page's queued write of the cell, on disk; the drain registers it as a writer.
    const ts = Date.now() - 1000;
    outbox.set("dead-1", { id: "dead-1", action: "retitle", args: [A, "y"], ts, owner: "dead", patches: { item_rows: { [A]: { title: "y" } } } } as any);
    let release!: () => void;
    store.getState()._setDispatch(async (a: string, _args: any, grouped: any) => { sent.push({ action: a, title: grouped?.item_rows?.[A]?.title }); await new Promise<void>((r) => { release = r; }); return null; });
    store.getState()._drainOutbox();
    await sleep(10);
    store.getState().retitle(A, "x");
    await sleep(10);
    release?.();
    await sleep(20);
    expect(sent.filter((s) => s.title === "x").length).toBe(1);
  });
});

// A forced cell is a durable write that plants no lock (RC23 ruling B): it
// survives its page (mid-nt 24, outbox 104549), and nothing of it is
// persisted, mirrored or relayed as a lock (outboxwide 491). Its residual with
// a dead page is in forcedResidual.test.ts.
describe("forced cells are durable and unlocked (RC23)", () => {
  const offline = () => {
    const p = page();
    // Offline: sends fail, rows park.
    p.store.getState()._setDispatch(async () => { throw new Error("offline"); });
    return p;
  };
  it("a forced-only row plants no lock and reaches disk with its cell, so a later page sends it", async () => {
    const { store, outbox } = await booted(offline());
    store.setState({ items: { [A]: { _id: A, title: "x", updated_at: 1 } }, pending: {} } as any);
    store.getState().retitle(A, "x");
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect([...outbox.values()].map((e) => (e.patches as any)?.item_rows?.[A]?.title)).toEqual(["x"]);
    expect([...outbox.values()].some((e) => (e.locks ?? []).length > 0)).toBe(false);
    // The page dies; a later page drains the shared outbox.
    const next = await booted(page(outbox));
    next.store.getState()._drainOutbox();
    await sleep(20);
    expect(next.sent.filter((s) => s.title !== undefined).map((s) => s.title)).toEqual(["x"]);
  });

  it("a mixed row reaches disk whole and unlocked; a later page's re-send trims its real cell against a newer write", async () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      both: action(function (this: any, id: string, title: string, n: number) { this.items[id].title = title; this.items[id].n = n; }),
      push: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    const outbox = new Map<string, OutboxEntry>();
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    store.getState()._setDispatch(async () => { throw new Error("offline"); });
    await sleep(5);
    // A cached row (no push since boot): the title write is forced, n is real.
    store.setState({ items: { [A]: { _id: A, title: "x", n: 1, updated_at: 1 } }, pending: {} } as any);
    store.getState().both(A, "x", 2);
    await sleep(20);
    const row = [...outbox.values()][0];
    expect(row.patches).toEqual({ item_rows: { [A]: { title: "x", n: 2 } } });
    expect((row.locks ?? []).map((l) => l.field)).toEqual(["n"]);
    // Another page's newer write of n, parked on disk; then a later page drains both.
    const ts = Date.now() + 10;
    outbox.set("other-1", { id: "other-1", action: "both", args: [A, "y", 3], ts, owner: "other", patches: { item_rows: { [A]: { n: 3 } } } } as any);
    const next = await booted(page(outbox, { dispatch: false }));
    const sends: any[] = [];
    next.store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => { sends.push(grouped?.item_rows?.[A] ?? null); return null; });
    next.store.getState()._drainOutbox();
    await sleep(40);
    // The dead page's row keeps its forced title and goes without n (the newer write owns it).
    expect(sends.some((p) => p && p.title === "x")).toBe(true);
    expect(sends.some((p) => p && p.n === 2)).toBe(false);
  });

  it("a same-value edit of a cell an undelivered row on disk writes since boot is durable, though no drain registered the row (outbox 104549)", async () => {
    // A dead page's write of the cell, parked on disk, which this page never drained (offline).
    const seed = new Map<string, OutboxEntry>();
    seed.set("dead-1", { id: "dead-1", action: "retitle", args: [A, "y"], ts: Date.now() - 1000, owner: "dead", patches: { item_rows: { [A]: { title: "y" } } } } as any);
    // Booted without a dispatch: nothing drains, so no drain registers the row.
    const p = page(seed, { dispatch: false });
    await sleep(5);
    // The cache shows the server's old value; the user sets it again.
    p.store.setState({ items: { [A]: { _id: A, title: "x", updated_at: 1 } }, pending: {} } as any);
    p.store.getState().retitle(A, "x");
    await sleep(20);
    // The page dies before any drain; a later page sends both rows, the user's last.
    const next = page(p.outbox);
    const titles: string[] = [];
    next.store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => { const t = grouped?.item_rows?.[A]?.title; if (t !== undefined) titles.push(t); return null; });
    next.store.getState()._drainOutbox();
    await sleep(40);
    expect(titles[titles.length - 1]).toBe("x");
  });

  it("a forced cell is dropped from a send once a newer write of it is known", async () => {
    const { store, outbox, sent } = await booted(offline());
    store.setState({ items: { [A]: { _id: A, title: "x", updated_at: 1 } }, pending: {} } as any);
    store.getState().retitle(A, "x"); // forced, parked in memory
    await sleep(10);
    store.getState().retitle(A, "z"); // a newer real write of the cell
    await sleep(10);
    store.getState()._setDispatch(async (a: string, _args: any, grouped: any) => { sent.push({ action: a, title: grouped?.item_rows?.[A]?.title }); return null; });
    store.getState()._drainOutbox();
    await sleep(40);
    const titles = sent.filter((s) => s.title !== undefined).map((s) => s.title);
    expect(titles).not.toContain("x");
    expect(titles[titles.length - 1]).toBe("z");
    void outbox;
  });
});

// App code compares what it reads by identity: reading the same object twice
// inside one action gives the same object (codecast's shared queue reorder:
// find a row, then filter it out of the array).
describe("the same-value watcher keeps identity inside an action", () => {
  it("on a watched record's array and on an unwatched key", async () => {
    const platform = createLocalFirstStore<any>({ ...CONFIG, registry: { ...(CONFIG as any).registry, queue: { persistence: { kind: "collection", key: "queue" } } } } as any, () => ({
      items: {},
      queue: {},
      pending: {},
      moveLast: action(function (this: any, id: string, key: "items" | "queue", m: string) {
        const row = this[key][id];
        const moving = row.list.find((r: any) => r.m === m);
        row.list = [...row.list.filter((r: any) => r !== moving), { ...moving, moved: true }];
      }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    const list = () => [{ m: "a" }, { m: "b" }, { m: "c" }];
    store.setState({ items: { [A]: { _id: A, list: list() } }, queue: { [A]: { _id: A, list: list() } }, pending: {} } as any);
    store.getState()._setDispatch(async () => null);
    store.getState().moveLast(A, "items", "a");
    store.getState().moveLast(A, "queue", "a");
    for (const key of ["items", "queue"]) expect(store.getState()[key][A].list.map((r: any) => r.m)).toEqual(["b", "c", "a"]);
  });
});

// A frozen object (a synced row the store froze whole, or one an action
// assigned) has read-only, non-configurable properties, and a Proxy's get trap
// must return such a property's own value. The watcher returned its wrapper,
// so reading a nested object of a frozen value threw (ct-113698, prod
// applyWorkbench → computeVisualOrder → current(draft)).
describe("the same-value watcher reads through a frozen value (ct-113698)", () => {
  const watched = (extra: Record<string, unknown>) => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({ items: {}, pending: {}, layout: null, ...extra }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.getState()._setDispatch(async () => null);
    return store;
  };

  it("on an unwatched key, directly and through mutative's current()", () => {
    const frozen = Object.freeze({ byId: Object.freeze({ [A]: Object.freeze({ order: Object.freeze(["x"]) }) }) });
    const reads: unknown[] = [];
    const store = watched({
      run: action(function (this: any) {
        this.layout = frozen;
        reads.push(this.layout.byId[A].order[0], current(this).layout.byId[A].order[0]);
      }),
    });
    expect(() => store.getState().run()).not.toThrow();
    expect(reads).toEqual(["x", "x"]);
  });

  it("on a frozen row and a frozen collection of a watched collection, still reporting the live row's write", async () => {
    const row = Object.freeze({ _id: A, title: "x", meta: Object.freeze({ tags: Object.freeze(["t"]) }) });
    const B = "b".repeat(32);
    const reads: unknown[] = [];
    const store = watched({
      run: action(function (this: any) {
        this.items[B] = row;
        reads.push(this.items[B].meta.tags[0], current(this).items[B].meta.tags[0]);
        this.items[A].title = "x";
      }),
      swap: action(function (this: any) {
        this.items = Object.freeze({ [A]: row });
        reads.push(this.items[A].meta.tags[0], current(this).items[A].meta.tags[0]);
      }),
    });
    const sent: string[] = [];
    store.getState()._setDispatch(async (a: string, _args: any, grouped: any) => { if (grouped?.item_rows?.[A]?.title !== undefined) sent.push(a); return null; });
    store.setState({ items: { [A]: { _id: A, title: "x", updated_at: 1 } } } as any);
    expect(() => store.getState().run()).not.toThrow();
    expect(() => store.getState().swap()).not.toThrow();
    expect(reads).toEqual(["t", "t", "t", "t"]);
    await sleep(10);
    expect(sent).toEqual(["run"]);
  });
});

// Outbox1 35: a forced cell is a writer like any other. A later page adopts a
// dead page's forced row, then the user sets the cell back to the shown value
// (forced in turn, behind the adopted row): the user's newer forced write
// takes the cell off the older adopted one, which never lands over it.
describe("a forced write outranks an older adopted row (outbox1 35)", () => {
  it("the adopter's own newer forced write is the cell's last write on the server", async () => {
    const t0 = Date.now() - 1000;
    const dead = new Map<string, OutboxEntry>([
      ["dead-1", { id: "dead-1", action: "retitle", args: [A, "x"], ts: t0, owner: "dead", patches: { item_rows: { [A]: { title: "x" } } }, locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "x", lock: "dead.1" }] } as any],
      ["dead-2", { id: "dead-2", action: "retitle", args: [A, "x"], ts: t0 + 1, owner: "dead", patches: { item_rows: { [A]: { title: "x" } } } } as any],
    ]);
    const p = page(dead, { dispatch: false });
    await sleep(5);
    // The server still shows "s"; the user sets it to "s" (same value, behind the pending rows: forced).
    p.store.setState({ items: { [A]: { _id: A, title: "s", updated_at: 1 } }, pending: {} } as any);
    p.store.getState().retitle(A, "s");
    await sleep(10);
    const server: string[] = [];
    p.store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => { const t = grouped?.item_rows?.[A]?.title; if (t !== undefined) server.push(t); return null; });
    p.store.getState()._drainOutbox();
    await sleep(60);
    // The adopted rows' "x" is trimmed off by the newer forced write: it never goes out.
    expect(server).toEqual(["s"]);
  });
});

// Mid 473: a dead page's older forced row and its newer write of the same
// cell, the newer one acknowledged but not yet removed, are both adopted. The
// newer write's replay is refused by its acked locks; the forced row has no
// lock, so nothing refuses it: the adopting page must never send its cell.
describe("an adopted forced row behind a newer acknowledged row (mid 473)", () => {
  it("goes out without its forced cell", async () => {
    const t0 = Date.now() - 1000;
    const cell = `item_rows\u0000${A}\u0000title`;
    const dead = new Map<string, OutboxEntry>([
      ["dead-1", { id: "dead-1", action: "retitle", args: [A, "s"], ts: t0, owner: "dead", patches: { item_rows: { [A]: { title: "s" } } }, forced: [cell] } as any],
      ["dead-2", { id: "dead-2", action: "retitle", args: [A, "x"], ts: t0 + 1, owner: "dead", after: ["dead-1"], patches: { item_rows: { [A]: { title: "x" } } }, locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "x", lock: "dead.2" }] } as any],
    ]);
    const p = page(dead, { dispatch: false });
    await sleep(5);
    const titles: string[] = [];
    // The server refuses a replay of the acknowledged newer write.
    p.store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => {
      const t = grouped?.item_rows?.[A]?.title;
      if (t !== undefined) titles.push(t);
      if (t === "x") throw Object.assign(new Error("already acked"), { refused: true });
      return null;
    });
    p.store.getState()._drainOutbox();
    await sleep(60);
    expect(titles).not.toContain("s");
  });
});

// Mid per-row 300284: another window's parked forced row of a cell never holds
// a newer real write of it. Its forced cell is dropped at send behind the newer
// write anyway; following it stranded the newer write behind a row that was
// never delivered, on every later host.
describe("a newer write and another window's parked forced row (mid per-row 300284)", () => {
  it("goes out at once, not behind the forced row", async () => {
    const cell = `item_rows\u0000${A}\u0000title`;
    const B = "b".repeat(32);
    const dead = new Map<string, OutboxEntry>([
      // An older row at the front of the outbox, on the same record (another field), whose send is never answered:
      // the drain is serial on A and stalls on it.
      ["front-1", { id: "front-1", action: "retitle", args: [A, "f"], ts: Date.now() - 2000, owner: "dead", patches: { item_rows: { [A]: { note: "f" } } } } as any],
      ["dead-1", { id: "dead-1", action: "retitle", args: [A, "s"], ts: Date.now() - 1000, owner: "dead", patches: { item_rows: { [A]: { title: "s" } } }, forced: [cell] } as any],
    ]);
    const p = page(dead, { dispatch: false });
    await sleep(5);
    p.store.getState().push([{ _id: A, title: "s", updated_at: 1 }]);
    const sent: string[] = [];
    // The front row hangs, so no drain reaches the forced row, which stays parked.
    p.store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => {
      if (grouped?.item_rows?.[A]?.note !== undefined) return new Promise(() => {});
      const t = grouped?.item_rows?.[A]?.title;
      if (t !== undefined) sent.push(t);
      return null;
    });
    await sleep(40);
    p.store.getState().retitle(A, "z");
    await sleep(40);
    expect(sent).toEqual(["z"]);
  });
});

describe("a newer write and another window's parked forced row behind a hung row of another record (RC36 (b))", () => {
  it("the drain sends the forced row past the hung row, and the newer write follows it, never held", async () => {
    const cell = `item_rows\u0000${A}\u0000title`;
    const B = "b".repeat(32);
    const dead = new Map<string, OutboxEntry>([
      // An older row at the front of the outbox whose send is never answered: every drain stalls on it.
      ["front-1", { id: "front-1", action: "retitle", args: [B, "f"], ts: Date.now() - 2000, owner: "dead", patches: { item_rows: { [B]: { title: "f" } } } } as any],
      ["dead-1", { id: "dead-1", action: "retitle", args: [A, "s"], ts: Date.now() - 1000, owner: "dead", patches: { item_rows: { [A]: { title: "s" } } }, forced: [cell] } as any],
    ]);
    const p = page(dead, { dispatch: false });
    await sleep(5);
    p.store.getState().push([{ _id: A, title: "s", updated_at: 1 }]);
    const sent: string[] = [];
    // The front row hangs, so no drain reaches the forced row, which stays parked.
    p.store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => {
      if (grouped?.item_rows?.[B]) return new Promise(() => {});
      const t = grouped?.item_rows?.[A]?.title;
      if (t !== undefined) sent.push(t);
      return null;
    });
    await sleep(40);
    p.store.getState().retitle(A, "z");
    await sleep(40);
    expect(sent).toEqual(["s", "z"]);
  });
});

// RC26: a forced (same-value) cell never delays a real write, on any path.
describe("a forced cell holds no real write (RC26)", () => {
  const B = "b".repeat(32);
  const C = "c".repeat(32);
  const store2 = (seed?: ReadonlyMap<string, OutboxEntry>, retryDelays: number[] = []) => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
      both: action(function (this: any, a: string, ta: string, b: string, tb: string) { this.items[a].title = ta; this.items[b].title = tb; }),
      push: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays, lockManager: null, stampClock: null });
    const store = platform.useStore;
    const outbox = new Map<string, OutboxEntry>(seed);
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    return { store, outbox };
  };

  it("a row whose own forced cell another window's parked row writes goes out at once (sweep@promote-km 162)", async () => {
    const t0 = Date.now() - 2000;
    const dead = new Map<string, OutboxEntry>([
      // The front row hangs, so no drain reaches the other window's parked write of B's title.
      ["front-1", { id: "front-1", action: "retitle", args: [C, "f"], ts: t0, owner: "dead", patches: { item_rows: { [C]: { title: "f" } } } } as any],
      ["other-1", { id: "other-1", action: "retitle", args: [B, "s"], ts: t0 + 1, owner: "dead", patches: { item_rows: { [B]: { title: "s" } } }, locks: [{ key: `items:${B}:title`, storeKey: "items", recordId: B, field: "title", value: "s", lock: "dead.1" }] } as any],
    ]);
    const { store } = store2(dead);
    await sleep(5);
    store.getState().push([{ _id: A, title: "a", updated_at: 1 }, { _id: B, title: "s", updated_at: 1 }, { _id: C, title: "c", updated_at: 1 }]);
    const sent: any[] = [];
    store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => {
      if (grouped?.item_rows?.[C]) return new Promise(() => {});
      if (grouped?.item_rows?.[A]) sent.push(grouped.item_rows[A].title);
      return null;
    });
    await sleep(40);
    // A real title on A, and B's title again at the value it shows (forced: a write of it is pending).
    store.getState().both(A, "z", B, "s");
    await sleep(40);
    expect(sent).toEqual(["z"]);
  });

  it("a newer real write is not held behind a retrying send's forced cell", async () => {
    const { store } = store2(undefined, [200]);
    await sleep(5);
    store.setState({ items: { [A]: { _id: A, title: "x", updated_at: 1 } }, pending: {} } as any);
    const sent: string[] = [];
    let first = true;
    store.getState()._setDispatch(async (_a: string, _args: any, grouped: any) => {
      const t = grouped?.item_rows?.[A]?.title;
      if (t === "x" && first) { first = false; throw new Error("transient"); }
      if (t !== undefined) sent.push(t);
      return null;
    });
    store.getState().retitle(A, "x"); // forced (no push since boot), fails once and retries in 200 ms
    await sleep(20);
    store.getState().retitle(A, "z"); // real, newer
    await sleep(40);
    expect(sent).toContain("z");
  });

  it("the drain holds no row on an `after` it shares only forced cells with (a row an earlier build parked)", async () => {
    const t0 = Date.now() - 2000;
    const cell = `item_rows\u0000${A}\u0000title`;
    const dead = new Map<string, OutboxEntry>([
      ["forced-1", { id: "forced-1", action: "retitle", args: [A, "s"], ts: t0, owner: "dead", patches: { item_rows: { [A]: { title: "s" } } }, forced: [cell] } as any],
      ["real-1", { id: "real-1", action: "retitle", args: [A, "z"], ts: t0 + 1, owner: "dead", after: ["forced-1"], patches: { item_rows: { [A]: { title: "z" } } }, locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "z", lock: "dead.2" }] } as any],
    ]);
    const { store } = store2(dead);
    await sleep(5);
    const sent: string[] = [];
    // The forced row cannot get through; the real row behind it must go out anyway.
    store.getState()._setDispatch(async (_a: string, args: any, grouped: any) => {
      if (args?.[1] === "s") throw new Error("unreachable"); // the forced row's call, whatever its patch
      const t = grouped?.item_rows?.[A]?.title;
      if (t !== undefined) sent.push(t);
      return null;
    });
    await sleep(60);
    expect(sent).toContain("z");
  });

  it("the drain holds a forced row behind its own page's undelivered write it follows on purpose (forcedAfter, RC42 101043)", async () => {
    const t0 = Date.now() - 2000;
    const cell = `item_rows\u0000${A}\u0000title`;
    const dead = new Map<string, OutboxEntry>([
      ["real-1", { id: "real-1", action: "retitle", args: [A, "r"], ts: t0, owner: "dead", patches: { item_rows: { [A]: { title: "r" } } }, locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "r", lock: "dead.1" }] } as any],
      ["forced-1", { id: "forced-1", action: "retitle", args: [A, "f"], ts: t0 + 1, owner: "dead", after: ["real-1"], forcedAfter: ["real-1"], patches: { item_rows: { [A]: { title: "f" } } }, forced: [cell] } as any],
    ]);
    const { store } = store2(dead);
    await sleep(5);
    const sent: string[] = [];
    // The row the forced one follows cannot get through: the forced row waits behind it, as any write of the cell would.
    store.getState()._setDispatch(async (_a: string, args: any) => {
      if (args?.[1] === "r") throw new Error("unreachable");
      sent.push(args?.[1]);
      return null;
    });
    await sleep(60);
    expect(sent).not.toContain("f");
  });
});

// RC42 soak 101043 4p.n (jx70wn8 2026-12-06): a forced same-value write follows its own page's held writes of the row.
describe("a forced cell behind its own page's held delete and restore of the row (RC42 101043)", () => {
  const B = "b".repeat(32);
  function held() {
    const platform = createLocalFirstStore<any>({ ...CONFIG, deleteActions: ["del"] } as PlatformConfig, () => ({
      items: {},
      pending: {},
      make: action(function (this: any, id: string, title: string) { this.items[id] = { _id: id, title }; }),
      del: action(function (this: any, id: string) { delete this.items[id]; }),
      restore: action(function (this: any, id: string, title: string) { this.items[id] = { _id: id, title }; }),
      retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
      push: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    const outbox = new Map<string, OutboxEntry>();
    const puts: OutboxEntry[] = [];
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); puts.push(structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    const sent: Array<{ action: string; title?: string }> = [];
    let answerCreate: () => void = () => {};
    const createAnswered = new Promise<void>((r) => { answerCreate = r; });
    store.getState()._setDispatch(async (a: string, _args: any, grouped: any) => {
      sent.push({ action: a, title: grouped?.item_rows?.[A]?.title });
      if (a === "make") await createAnswered;
      return null;
    });
    return { store, puts, sent, answerCreate };
  }

  it("is sent after the delete, the restore and the edit it restates, so the row ends on the user's value", async () => {
    const { store, puts, sent, answerCreate } = held();
    await booted(null);
    store.getState().push([{ _id: B, title: "b", updated_at: 1 }]);
    // The create of the row is on the wire, unanswered; the delete waits on it, the restore (an undo) on the delete.
    store.getState().make(A, "3");
    await sleep(5);
    store.getState().del(A);
    store.getState().restore(A, "3");
    // The user's edit waits behind them, as any write of the row does.
    store.getState().retitle(A, "1");
    await sleep(5);
    // The user writes the value the page shows again: a forced cell, no lock.
    store.getState().retitle(A, "1");
    await sleep(5);
    // Nothing behind the create has gone out yet, the forced write included.
    expect(sent.map((s) => s.action)).toEqual(["make"]);
    const forcedRow = [...puts].reverse().find((e) => (e.forced ?? []).length > 0);
    expect(forcedRow).toBeDefined();
    answerCreate();
    for (let i = 0; i < 20 && sent.length < 5; i++) await sleep(5);
    const order = sent.map((s) => `${s.action}${s.title !== undefined ? `=${s.title}` : ""}`);
    expect(order.indexOf("del")).toBeGreaterThan(0);
    expect(order.lastIndexOf("retitle=1")).toBeGreaterThan(order.indexOf("restore=3"));
    expect(order[order.length - 1]).toBe("retitle=1");
    // It follows them through forcedAfter, and still plants no lock (RC23 ruling B).
    expect(forcedRow!.forcedAfter?.length).toBeGreaterThan(0);
    expect(forcedRow!.locks ?? []).toEqual([]);
  });
});

// RC42 soak 100679: the rows are a dead page's, adopted here. Its create hangs, its delete and restore wait on it, and
// its locked edit of the cell waits on them. This page's same-value write of the cell must not go out ahead of them:
// its ack would trim the adopted edit, and the restore would land the older value last.
describe("a forced-only write behind a dead page's adopted delete, restore and edit of the row (RC42 100679)", () => {
  function pageOf(seed: ReadonlyMap<string, OutboxEntry>, hangMake: Promise<void>) {
    const platform = createLocalFirstStore<any>({ ...CONFIG, deleteActions: ["del"] } as PlatformConfig, () => ({
      items: {},
      pending: {},
      make: action(function (this: any, id: string, title: string) { this.items[id] = { _id: id, title }; }),
      del: action(function (this: any, id: string) { delete this.items[id]; }),
      restore: action(function (this: any, id: string, title: string) { this.items[id] = { _id: id, title }; }),
      retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
      both: action(function (this: any, a: string, ta: string, b: string, tb: string) { this.items[a].title = ta; this.items[b].title = tb; }),
      push: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    const outbox = new Map<string, OutboxEntry>(seed);
    const puts: OutboxEntry[] = [];
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); puts.push(structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    const sent: string[] = [];
    store.getState()._setDispatch(async (a: string, _args: any, grouped: any) => {
      const t = grouped?.item_rows?.[A]?.title;
      sent.push(`${a}${t !== undefined ? `=${t}` : ""}`);
      if (a === "make") await hangMake;
      return null;
    });
    return { store, outbox, puts, sent };
  }

  it("follows the adopted rows, so the row ends on the user's value", async () => {
    // The dead page: its create is on the wire forever, so its delete, restore and edit stay on disk.
    const dead = pageOf(new Map(), new Promise<void>(() => {}));
    await booted(null);
    dead.store.getState().make(A, "3");
    await sleep(5);
    dead.store.getState().del(A);
    dead.store.getState().restore(A, "3");
    dead.store.getState().retitle(A, "1");
    await sleep(10);
    const seed = new Map([...dead.outbox].map(([id, e]) => [id, { ...structuredClone(e), owner: "dead" } as OutboxEntry]));
    expect(seed.size).toBe(4);
    let answer: () => void = () => {};
    const p = pageOf(seed, new Promise<void>((r) => { answer = r; }));
    await booted(null);
    p.store.getState()._drainOutbox();
    await sleep(10);
    // This page shows the adopted edit's value; the user writes it again (forced: a row on disk writes the cell).
    p.store.setState({ items: { [A]: { _id: A, title: "1" } } } as any);
    p.store.getState().retitle(A, "1");
    await sleep(10);
    const forcedRow = [...p.puts].reverse().find((e) => (e.forced ?? []).length > 0);
    expect(forcedRow).toBeDefined();
    expect(forcedRow!.locks ?? []).toEqual([]);
    expect(p.sent.filter((s) => s.startsWith("retitle"))).toEqual([]);
    answer();
    for (let i = 0; i < 40 && p.sent.length < 5; i++) await sleep(5);
    expect(p.sent).toEqual(["make", "del", "restore", "retitle=1", "retitle=1"]);
    // It follows the adopted rows through forcedAfter.
    expect(forcedRow!.forcedAfter?.length).toBeGreaterThan(0);
  });

  it("a mixed row's forced cell goes out ahead of them, and its ack leaves the adopted edit to land after the restore", async () => {
    const B = "b".repeat(32);
    const dead = pageOf(new Map(), new Promise<void>(() => {}));
    await booted(null);
    dead.store.getState().make(A, "3");
    await sleep(5);
    dead.store.getState().del(A);
    dead.store.getState().restore(A, "3");
    dead.store.getState().retitle(A, "1");
    await sleep(10);
    const seed = new Map([...dead.outbox].map(([id, e]) => [id, { ...structuredClone(e), owner: "dead" } as OutboxEntry]));
    const twin = [...seed.values()].find((e) => e.action === "retitle")!;
    let answer: () => void = () => {};
    const p = pageOf(seed, new Promise<void>((r) => { answer = r; }));
    await booted(null);
    p.store.getState().push([{ _id: B, title: "b", updated_at: 1 }]);
    p.store.getState()._drainOutbox();
    await sleep(10);
    p.store.setState({ items: { ...p.store.getState().items, [A]: { _id: A, title: "1" } } } as any);
    // A real write of B and the shown value of A's title again (forced) in one row: the real cell waits on nothing.
    p.store.getState().both(A, "1", B, "z");
    await sleep(20);
    expect(p.sent).toContain("both=1");
    // Its ack took no cell off the adopted edit, which still waits on disk behind the delete and the restore.
    expect(p.outbox.get(twin.id)?.patches).toEqual(twin.patches);
    answer();
    for (let i = 0; i < 40 && !p.sent.slice(p.sent.indexOf("restore")).includes("retitle=1"); i++) await sleep(5);
    expect(p.sent.indexOf("retitle=1")).toBeGreaterThan(p.sent.indexOf("restore"));
  });
});
