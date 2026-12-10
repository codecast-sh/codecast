import { describe, expect, it } from "bun:test";
import { action, mutativeMiddleware, sync } from "./middleware";
import { defaultStampClock, STAMP_CLOCK_MAX_LEAD_MS } from "./stampClock";
import { createSyncEngine } from "./syncEngine";
import type { OutboxEntry, PlatformConfig } from "./types";

// An older parked write must never land a cell a later write already
// delivered, however many reloads sit between them: the later write's row is
// gone from disk by then, so nothing in memory remembers it.

const R = "r".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "outbox-replay",
  dbVersion: 1,
  registry: {
    items: { localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: {},
  },
  syncRegistry: {},
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// The server: applies each delivered patch set in arrival order. `hold`
// keeps one action's next send on the wire until released, then fails it.
function makeServer() {
  const rows: Record<string, Record<string, any>> = {};
  const held = new Map<string, () => void>();
  const holding = new Set<string>();
  const sent: string[] = [];
  const fn = async (action: string, _args: any, patches: any) => {
    sent.push(action);
    if (holding.has(action)) {
      holding.delete(action);
      await new Promise<void>((resolve) => held.set(action, resolve));
      throw new Error("network down");
    }
    for (const [, byRow] of Object.entries(patches ?? {})) {
      for (const [row, fields] of Object.entries(byRow as Record<string, any>)) {
        rows[row] = { ...(rows[row] ?? {}), ...(fields as Record<string, any>) };
      }
    }
    return {};
  };
  return {
    rows,
    sent,
    fn,
    holdThenFail(name: string) { holding.add(name); },
    release(name: string) { held.get(name)?.(); held.delete(name); },
  };
}

// One page load: a store over the shared outbox table.
function page(outbox: Map<string, OutboxEntry>, seed: Record<string, any> = { [R]: { _id: R, title: "t0", color: "c0" } }, retryDelays: number[] = [], pending: Record<string, any> = {}) {
  let state: any;
  const set = (n: any) => { state = n; };
  const wrapped = mutativeMiddleware(
    () => ({
      items: seed,
      pending,
      setTitle: action(function (this: any, title: string) {
        this.items[R].title = title;
      }),
      writeA: action(function (this: any) {
        this.items[R].title = "old";
        this.items[R].color = "a";
      }),
      writeB: action(function (this: any) {
        this.items[R].title = "new";
      }),
    }),
    CONFIG,
    { retryDelays, lockManager: null },
  )(set, () => state, { setState: () => {} });
  state = wrapped;
  // The live state (set replaces it): what the page holds now.
  (wrapped as any).now = () => state;
  wrapped._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    // Pages share the table, so a rewrite is atomic and never brings back a removed row.
    async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => {
      const cur = outbox.get(id);
      const next = cur && edit(structuredClone(cur));
      if (next) outbox.set(id, structuredClone(next));
    },
  );
  return wrapped;
}

async function settle(outbox: Map<string, OutboxEntry>, until: () => boolean) {
  for (let i = 0; i < 200 && !until(); i++) await sleep(2);
  await sleep(5);
  void outbox;
}

describe("a replayed older write never undoes a later delivered one", () => {
  // A is on the wire when B (which writes one of A's cells) is made, so B
  // does not wait for it; B lands, then A fails and parks. In this page the
  // writer index trims A's retry; after a reload nothing remembers B.
  async function strandA(outbox: Map<string, OutboxEntry>, server: ReturnType<typeof makeServer>) {
    const p1 = page(outbox);
    p1._setDispatch(server.fn);
    server.holdThenFail("writeA");
    p1.writeA();
    await sleep(2);
    p1.writeB();
    await settle(outbox, () => server.rows[R]?.title === "new");
    server.release("writeA");
    await settle(outbox, () => outbox.size === 1);
    expect(server.rows[R]).toEqual({ title: "new" });
    expect([...outbox.values()].map((e) => e.action)).toEqual(["writeA"]);
    return p1;
  }

  it("reload, drain: B's cells win and A delivers only what B did not write", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const server = makeServer();
    const p1 = await strandA(outbox, server);
    p1._clearRuntimeBindings();
    const p2 = page(outbox);
    p2._setDispatch(server.fn);
    await settle(outbox, () => outbox.size === 0);
    expect(outbox.size).toBe(0);
    expect(server.rows[R]).toEqual({ title: "new", color: "a" });
  });

  it("the parked row on disk no longer carries B's cell", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const server = makeServer();
    await strandA(outbox, server);
    const [row] = [...outbox.values()];
    expect(row!.patches.item_rows[R]).toEqual({ color: "a" });
  });

  it("a drain in the same page trims too", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const server = makeServer();
    const p1 = await strandA(outbox, server);
    p1._drainOutbox();
    await settle(outbox, () => outbox.size === 0);
    expect(server.rows[R]).toEqual({ title: "new", color: "a" });
  });

  it("a page that died with A and B both on the wire: B's delivery after reload trims A on disk", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const server = makeServer();
    const p1 = page(outbox);
    p1._setDispatch(() => new Promise(() => {}));
    p1.writeA();
    p1.writeB();
    await sleep(5);
    expect(outbox.size).toBe(2);
    expect([...outbox.values()].find((e) => e.action === "writeB")!.after).toBeUndefined();
    p1._clearRuntimeBindings();

    const p2 = page(outbox);
    server.holdThenFail("writeA");
    p2._setDispatch(server.fn);
    await sleep(5);
    server.release("writeA");
    await settle(outbox, () => outbox.size === 1);
    expect(server.rows[R]).toEqual({ title: "new" });
    expect([...outbox.values()][0]!.patches.item_rows[R]).toEqual({ color: "a" });
    p2._clearRuntimeBindings();

    const p3 = page(outbox);
    p3._setDispatch(server.fn);
    await settle(outbox, () => outbox.size === 0);
    expect(server.rows[R]).toEqual({ title: "new", color: "a" });
  });

  it("offline A then B: B waits for A, and a reload delivers both in order", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const server = makeServer();
    const p1 = page(outbox);
    p1.writeA();
    p1.writeB();
    await sleep(5);
    expect(outbox.size).toBe(2);
    const p2 = page(outbox);
    p2._setDispatch(server.fn);
    await settle(outbox, () => outbox.size === 0);
    expect(server.sent).toEqual(["writeA", "writeB"]);
    expect(server.rows[R]).toEqual({ title: "new", color: "a" });
  });
});

describe("tester F7: a row an earlier page left is older than every write of this page", () => {
  it("f7g: a page that writes before any drain and dies still stores its row after the earlier page's", async () => {
    const realNow = Date.now;
    Date.now = () => 3_000_000;
    try {
      const outbox = new Map<string, OutboxEntry>();
      const server = makeServer();
      const p1 = page(outbox);
      p1._setDispatch(() => new Promise(() => {}));
      p1.writeA();
      p1.writeA();
      await sleep(5);
      p1._clearRuntimeBindings();
      const p2 = page(outbox);
      p2.writeB();
      await sleep(10);
      p2._clearRuntimeBindings();
      const order = [...outbox.values()].sort((a, b) => a.ts - b.ts).map((e) => e.action);
      expect(order).toEqual(["writeA", "writeA", "writeB"]);
      const p3 = page(outbox);
      p3._setDispatch(server.fn);
      await settle(outbox, () => outbox.size === 0);
      expect(server.rows[R]).toEqual({ title: "new", color: "a" });
    } finally {
      Date.now = realNow;
    }
  });

  // A reload inside one millisecond (or a clock stepped back) gave this
  // page's first write the ts of the earlier page's row, so the drain's retry
  // of that row did not count the live write as later and put its old value
  // back on the server.
  it("same-millisecond reload: the drain's retry of A drops the cell a live B wrote", async () => {
    const realNow = Date.now;
    Date.now = () => 1_000_000;
    try {
      const outbox = new Map<string, OutboxEntry>();
      const server = makeServer();
      const p1 = page(outbox);
      p1.writeA();
      await sleep(5);
      expect(outbox.size).toBe(1);
      p1._clearRuntimeBindings();

      const p2 = page(outbox, undefined, [20]);
      server.holdThenFail("writeA");
      p2._setDispatch(server.fn);
      await sleep(5);
      server.release("writeA");
      await sleep(2);
      p2.writeB();
      await settle(outbox, () => outbox.size === 0);
      expect(server.rows[R]).toEqual({ title: "new", color: "a" });
      expect(server.sent.at(-1)).toBe("writeB");
    } finally {
      Date.now = realNow;
    }
  });

  it("a page's own row written before the drain loads sorts after the earlier page's rows on disk", async () => {
    const realNow = Date.now;
    Date.now = () => 2_000_000;
    try {
      const outbox = new Map<string, OutboxEntry>();
      const p1 = page(outbox);
      p1.writeA();
      p1.writeA();
      await sleep(5);
      p1._clearRuntimeBindings();
      const p2 = page(outbox);
      p2.writeB();
      await sleep(5);
      p2._setDispatch(() => new Promise(() => {}));
      await sleep(10);
      const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts).map((e) => e.action);
      expect(rows).toEqual(["writeA", "writeA", "writeB"]);
      expect(new Set([...outbox.values()].map((e) => e.ts)).size).toBe(3);
    } finally {
      Date.now = realNow;
    }
  });
});

describe("tester F10: a lock no outbox row carries after a reload has landed", () => {
  // The earlier page delivered the create, and its retirement of the include
  // lock died with the page. Nothing can echo that lock any more: a complete
  // answer without the row (the server deleted it) must take the row away.
  // An app that retires locks through its own acknowledgements (landLocksOnAck:
  // false) never retires a landed lock, and the earlier page may as well have
  // seen the write refused (F23): there the sweep releases them instead.
  for (const landLocksOnAck of [true, false]) it(`a server-deleted row goes on the next complete push (landLocksOnAck ${landLocksOnAck})`, async () => {
    const outbox = new Map<string, OutboxEntry>();
    const cfg: PlatformConfig = { ...CONFIG, landLocksOnAck };
    const engine = createSyncEngine({ ...cfg, syncRegistry: { items: { kind: "collection" } } });
    let state: any;
    const set = (n: any) => { state = n; };
    const wrapped = mutativeMiddleware(
      () => ({
        items: { [R]: { _id: R, title: "made" } },
        pending: {
          [`items:${R}`]: { type: "include", ts: 1, lock: "earlier.1" },
          [`items:${R}:title`]: { type: "field", value: "made", ts: 1, lock: "earlier.2" },
          [`items:hand`]: { type: "include", ts: 1 },
        },
        push: sync(function (this: any, rows: any[]) { engine.syncTable(this, "items", rows); }),
      }),
      cfg,
      { retryDelays: [], lockManager: null },
    )(set, () => state, { setState: () => {} });
    state = wrapped;
    wrapped._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()],
    );
    wrapped._setDispatch(async () => ({}));
    await sleep(10);
    if (landLocksOnAck) {
      expect(state.pending[`items:${R}`]?.landed).toBe(true);
      expect(state.pending[`items:${R}:title`]?.landed).toBe(true);
    } else {
      expect(state.pending[`items:${R}`]).toBeUndefined();
      expect(state.pending[`items:${R}:title`]).toBeUndefined();
    }
    expect(state.pending[`items:hand`]?.landed).toBeUndefined();
    state.push([]);
    expect(state.items[R]).toBeUndefined();
    expect(state.pending[`items:${R}`]).toBeUndefined();
  });
});

describe("tester F11: a live edit of a row its replayed create has not made yet is refused and rolled back", () => {
  // Since G1-a (jx70wn8's ruling, mixed versions): another window's parked
  // create no longer holds a live edit of its row. A window on an older build
  // that took over sent its own edits at once and drained such rows later, so a
  // held edit landed after its newer ones. An edit that reaches the server
  // before its row's create is refused, as a Convex patch of a missing document
  // is, and rolled back: visible, as on main. (Codecast sends no edit of a stub
  // row at all: groupPatchesByTable skips ids the server did not issue.)

  // A create's grouped patches name no row, so nothing ordered an edit behind
  // its replay: after a reload the edit overtook the create and hit a row the
  // server did not have yet.
  it("the edit is refused before the create lands, and the row shows the create's value", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const N = "n".repeat(32);
    const cfg: PlatformConfig = { ...CONFIG, registry: { ...CONFIG.registry } };
    const mk = (items: Record<string, any> = {}) => {
      let state: any;
      const set = (n: any) => { state = n; };
      const w = mutativeMiddleware(
        () => ({
          items,
          pending: {},
          make: action(function (this: any) { this.items[N] = { _id: N, title: "new" }; }),
          edit: action(function (this: any) { this.items[N].title = "edited"; }),
        }),
        cfg,
        { retryDelays: [], lockManager: null },
      )(set, () => state, { setState: () => {} });
      state = w;
      (w as any).now = () => state;
      w._setOutbox(
        async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
        async (id: string) => { outbox.delete(id); },
        async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
      );
      return w;
    };
    const p1 = mk();
    p1.make();
    await sleep(5);
    p1._clearRuntimeBindings();
    const applied: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const p2 = mk({ [N]: { _id: N, title: "new" } });
    let created = false;
    p2._setDispatch(async (action: string) => {
      if (action === "make") { await gate; created = true; }
      else if (!created) throw new Error("Uncaught Error: not found");
      applied.push(action);
      return {};
    });
    await sleep(5);
    p2.edit();
    await sleep(5);
    release();
    await settle(outbox, () => outbox.size === 0);
    expect(applied).toEqual(["make"]);
    expect((p2 as any).now().items[N].title).toBe("new");
  });
});

describe("tester F15 / review 1: another window's row is not an earlier page's unless it was on disk first", () => {
  // Every other owner's row was ranked older than every write of this page.
  // A row a live (or since closed) window parked after this page started can
  // be newer, and this page's replay then put its older value over it.
  it("a newer write a sibling parked after this page started wins over this page's older one", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const server = makeServer();
    const a = page(outbox);
    a.writeA();
    await sleep(5);
    const b = page(outbox);
    b.writeB();
    await sleep(5);
    b._clearRuntimeBindings();
    a._setDispatch(server.fn);
    await settle(outbox, () => outbox.size === 1);
    // Without a lock manager, A cannot tell that B is gone: B's row is left
    // to its owner, and the next page's first read sends it after A's.
    expect(server.sent).toEqual(["writeA"]);
    a._clearRuntimeBindings();
    const c = page(outbox);
    c._setDispatch(server.fn);
    await settle(outbox, () => outbox.size === 0);
    expect(server.rows[R]?.title).toBe("new");
  });
});

describe("review 2: a trim and a restamp of the same row never overwrite each other", () => {
  // trimRowsOnDisk read and put rows outside the row's write chain and under
  // their in-memory stamp, so a trim racing the restamp put the earlier stamp
  // back (newer rows sorted first after a reload).
  it("rows a peer trims while their restamp is in flight keep both the trim and the new stamp", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const future = Date.now() + 60_000;
    outbox.set("old", { id: "old", action: "writeB", args: [], patches: { item_rows: { [R]: { color: "z" } } }, ts: future, owner: "gone" } as any);
    const p = page(outbox);
    // Slow storage: a read is a snapshot at call time, a write lands later.
    p._setOutbox(
      async (e: OutboxEntry) => { const c = structuredClone(e); await sleep(3); outbox.set(c.id, c); },
      async (id: string) => { await sleep(3); outbox.delete(id); },
      async () => { const snap = [...outbox.values()].map((e) => structuredClone(e)); await sleep(6); return snap; },
    );
    p.writeA();
    p.writeA();
    await sleep(4);
    (p as any)._notePeerWrite([{ key: "items", upserts: [{ _id: R, title: "peer" }] }], true);
    await sleep(80);
    const mine = [...outbox.values()].filter((e) => e.id !== "old");
    expect(mine).toHaveLength(2);
    for (const e of mine) {
      expect(e.ts).toBeGreaterThan(future);
      expect(e.patches?.item_rows?.[R]?.title).toBeUndefined();
    }
  });
});

describe("review 5: an edit made while the first drain still reads disk is refused when it reaches the server before its create", () => {
  // Since G1-a (jx70wn8's ruling, mixed versions): another window's parked
  // create no longer holds a live edit of its row. A window on an older build
  // that took over sent its own edits at once and drained such rows later, so a
  // held edit landed after its newer ones. An edit that reaches the server
  // before its row's create is refused, as a Convex patch of a missing document
  // is, and rolled back: visible, as on main. (Codecast sends no edit of a stub
  // row at all: groupPatchesByTable skips ids the server did not issue.)

  // A create's grouped patches name no row, so nothing ordered an edit behind
  // its replay: after a reload the edit overtook the create and hit a row the
  // server did not have yet.
  it("the edit is refused and rolled back; the create lands", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const N = "n".repeat(32);
    const cfg: PlatformConfig = { ...CONFIG, registry: { ...CONFIG.registry } };
    const mk = (items: Record<string, any> = {}) => {
      let state: any;
      const set = (n: any) => { state = n; };
      const w = mutativeMiddleware(
        () => ({
          items,
          pending: {},
          make: action(function (this: any) { this.items[N] = { _id: N, title: "new" }; }),
          edit: action(function (this: any) { this.items[N].title = "edited"; }),
        }),
        cfg,
        { retryDelays: [], lockManager: null },
      )(set, () => state, { setState: () => {} });
      state = w;
      (w as any).now = () => state;
      w._setOutbox(
        async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
        async (id: string) => { outbox.delete(id); },
        async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
      );
      return w;
    };
    const p1 = mk();
    p1.make();
    await sleep(5);
    p1._clearRuntimeBindings();
    const applied: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const p2 = mk({ [N]: { _id: N, title: "new" } });
    // A slow first read: the edit is made while the drain still waits on disk.
    p2._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => { const snap = [...outbox.values()].map((e) => structuredClone(e)); await sleep(15); return snap; },
    );
    let created = false;
    p2._setDispatch(async (action: string) => {
      if (action === "make") { await gate; created = true; }
      else if (!created) throw new Error("Uncaught Error: not found");
      applied.push(action);
      return {};
    });
    await sleep(2);
    p2.edit();
    await sleep(5);
    release();
    await settle(outbox, () => outbox.size === 0);
    expect(applied).toEqual(["make"]);
    expect((p2 as any).now().items[N].title).toBe("new");
  });
});

describe("review2-3: an edit made while another page's create is failing is refused and rolled back", () => {
  // Since G1-a (jx70wn8's ruling, mixed versions): another window's parked
  // create no longer holds a live edit of its row. A window on an older build
  // that took over sent its own edits at once and drained such rows later, so a
  // held edit landed after its newer ones. An edit that reaches the server
  // before its row's create is refused, as a Convex patch of a missing document
  // is, and rolled back: visible, as on main. (Codecast sends no edit of a stub
  // row at all: groupPatchesByTable skips ids the server did not issue.)

  // A create's grouped patches name no row, so nothing ordered an edit behind
  // its replay: after a reload the edit overtook the create and hit a row the
  // server did not have yet.
  it("the edit is refused while the row is missing; the create lands on a later drain", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const N = "n".repeat(32);
    const cfg: PlatformConfig = { ...CONFIG, registry: { ...CONFIG.registry } };
    const mk = (items: Record<string, any> = {}) => {
      let state: any;
      const set = (n: any) => { state = n; };
      const w = mutativeMiddleware(
        () => ({
          items,
          pending: {},
          make: action(function (this: any) { this.items[N] = { _id: N, title: "new" }; }),
          edit: action(function (this: any) { this.items[N].title = "edited"; }),
        }),
        cfg,
        { retryDelays: [], lockManager: null },
      )(set, () => state, { setState: () => {} });
      state = w;
      (w as any).now = () => state;
      w._setOutbox(
        async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
        async (id: string) => { outbox.delete(id); },
        async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
      );
      return w;
    };
    const p1 = mk();
    p1.make();
    await sleep(5);
    p1._clearRuntimeBindings();
    const applied: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const p2 = mk({ [N]: { _id: N, title: "new" } });
    // A slow first read: the edit is made while the drain still waits on disk.
    p2._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => { const snap = [...outbox.values()].map((e) => structuredClone(e)); await sleep(15); return snap; },
    );
    let failMake = 2;
    let created = false;
    p2._setDispatch(async (action: string) => {
      if (action === "make") { if (failMake-- > 0) throw new Error("network down"); created = true; }
      else if (!created) throw new Error("Uncaught Error: not found");
      applied.push(action);
      return {};
    });
    await sleep(2);
    p2.edit();
    await sleep(40);
    // The edit went out and was refused: the row was not on the server yet.
    expect(applied).toEqual([]);
    expect((p2 as any).now().items[N].title).toBe("new");
    // Drains (reconnects, ticks) until the create lands.
    for (let i = 0; i < 5 && outbox.size > 0; i++) {
      p2._drainOutbox();
      await settle(outbox, () => outbox.size === 0);
    }
    expect(applied).toEqual(["make"]);
    expect((p2 as any).now().items[N].title).toBe("new");
    void release;
  });
});

describe("tester F36: an acknowledged write is never sent again, whatever its row's create did", () => {
  // F18 re-sent the writes of a row delivered while its create was failing,
  // on a server that took an edit of a missing row and dropped it. A server
  // refuses that edit (a Convex patch of a missing document throws), so an
  // acknowledgement means the write landed; sending it again landed an older
  // value over a newer one from another window (F36).
  it("single window: an edit that reached the server before its row is refused once and rolled back", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const N = "w".repeat(32);
    const server: Record<string, any> = {};
    const edits: any[] = [];
    let failCreate = true;
    let state: any;
    const set = (n: any) => { state = n; };
    const w = mutativeMiddleware(
      () => ({
        items: {} as Record<string, any>,
        pending: {},
        make: action(function (this: any) { this.items[N] = { _id: N, title: "new" }; }),
        edit: action(function (this: any) { this.items[N].title = "edited"; }),
      }),
      CONFIG,
      { retryDelays: [20], lockManager: null },
    )(set, () => state, { setState: () => {} });
    state = w;
    w._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)),
    );
    w._setDispatch(async (action: string, _args: any, patches: any) => {
      if (action === "make") {
        if (failCreate) { failCreate = false; throw new Error("network down"); }
        server[N] = { title: "new" };
        return {};
      }
      edits.push(patches?.item_rows);
      for (const id of Object.keys((patches?.item_rows ?? {}) as Record<string, any>)) if (!server[id]) throw new Error("Uncaught Error: not found");
      for (const [id, f] of Object.entries((patches?.item_rows ?? {}) as Record<string, any>)) server[id] = { ...server[id], ...f };
      return {};
    });
    w.make();
    w.edit();
    await settle(outbox, () => outbox.size === 0 && !!server[N]);
    await sleep(60);
    expect(edits.length).toBe(1);
    expect(server[N]).toEqual({ title: "new" });
    expect(state.items[N].title).toBe("new");
  });

  it("a notice that another window's create of the row needed a retry sends nothing again", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const N = "w".repeat(32);
    const sent: any[] = [];
    let state: any;
    const set = (n: any) => { state = n; };
    const w = mutativeMiddleware(
      () => ({
        items: { [N]: { _id: N, title: "new" } } as Record<string, any>,
        pending: {},
        edit: action(function (this: any) { this.items[N].title = "edited"; }),
      }),
      CONFIG,
      { retryDelays: [], lockManager: null },
    )(set, () => state, { setState: () => {} });
    state = w;
    w._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)),
    );
    w._setDispatch(async (_action: string, _args: any, patches: any) => { sent.push(patches); return {}; });
    w.edit();
    await settle(outbox, () => outbox.size === 0 && sent.length === 1);
    state._noteRecreated([{ key: "items", id: N, ts: 0 }]);
    await sleep(60);
    expect(sent.length).toBe(1);
  });

  // f36-128310: a live send was acknowledged; before its row left the outbox
  // (its delivery first reads the outbox, to trim other windows' older rows),
  // a drain reached the row, found no live send and no retirement, and sent
  // it again after a newer write.
  it("a drain that reaches a row between its live send's acknowledgement and its removal does not send it", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const N = "w".repeat(32);
    const O = "o".repeat(32);
    // Another window's row on disk, so a delivery reads the outbox to trim.
    outbox.set("other", { id: "other", action: "edit", args: [], patches: { item_rows: { [O]: { title: "o" } } }, ts: 1, owner: "gone" } as any);
    const sent: string[] = [];
    let slow = false;
    let state: any;
    const set = (n: any) => { state = n; };
    const w = mutativeMiddleware(
      () => ({
        items: { [N]: { _id: N, title: "s" }, [O]: { _id: O, title: "o0" } } as Record<string, any>,
        pending: {},
        edit: action(function (this: any, v: string) { this.items[N].title = v; }),
      }),
      CONFIG,
      { retryDelays: [], lockManager: null },
    )(set, () => state, { setState: () => {} });
    state = w;
    w._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => {
        const rows = [...outbox.values()].map((e) => structuredClone(e));
        if (slow) { slow = false; await sleep(80); }
        return rows;
      },
    );
    let gate: (() => void) | null = null;
    w._setDispatch(async (_action: string, _args: any, patches: any) => {
      const v = patches?.item_rows?.[N]?.title;
      if (v === "x") { await new Promise<void>((r) => { gate = r; }); slow = true; }
      if (v !== undefined) sent.push(v);
      return {};
    });
    await settle(outbox, () => !outbox.has("other"));
    w.edit("x");
    await sleep(10);
    gate!();
    await sleep(20);
    w._drainOutbox();
    await sleep(20);
    w.edit("y");
    await sleep(250);
    expect(sent.filter((v) => v === "x").length).toBe(1);
    expect(sent[sent.length - 1]).toBe("y");
  });

  // A page acknowledged its send and died (or its removal failed) before the
  // row left disk. The next page must remove that row, never send it.
  it("a row a page acknowledged but did not remove is never sent by the next page", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const a = page(outbox);
    const sentA: any[] = [];
    // The removal never reaches disk: the page dies first.
    a._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async () => { throw new Error("page gone"); },
      async () => [...outbox.values()].map((e) => structuredClone(e)),
      async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => {
        const cur = outbox.get(id);
        const next = cur && edit(structuredClone(cur));
        if (next) outbox.set(id, next);
      },
    );
    a._setDispatch(async (_x: string, _y: any, patches: any) => { sentA.push(patches); return {}; });
    a.setTitle("acked");
    await sleep(40);
    expect(sentA.length).toBe(1);
    expect([...outbox.values()].map((e) => e.acked)).toEqual([true]);
    const b = page(outbox);
    const sentB: any[] = [];
    b._setDispatch(async (_x: string, _y: any, patches: any) => { sentB.push(patches); return {}; });
    b._drainOutbox();
    await sleep(60);
    expect(sentB.length).toBe(0);
    expect(outbox.size).toBe(0);
  });

  it("an acknowledged bulk write is not sent again when a create of one of its rows needed a retry", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const N = "w".repeat(32);
    const E = "e".repeat(32);
    const server: Record<string, any> = { [E]: { title: "e0" } };
    const sent: any[] = [];
    let failCreate = true;
    let state: any;
    const set = (n: any) => { state = n; };
    const w = mutativeMiddleware(
      () => ({
        items: { [E]: { _id: E, title: "e0" } } as Record<string, any>,
        pending: {},
        make: action(function (this: any) { this.items[N] = { _id: N, title: "new" }; }),
        bulk: action(function (this: any) { this.items[E].title = "b"; }),
        later: action(function (this: any) { this.items[E].title = "c"; }),
      }),
      CONFIG,
      { retryDelays: [20], lockManager: null },
    )(set, () => state, { setState: () => {} });
    state = w;
    w._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)),
    );
    w._setDispatch(async (action: string, _args: any, patches: any) => {
      if (action === "make") {
        if (failCreate) { failCreate = false; throw new Error("network down"); }
        server[N] = { title: "new" };
        return {};
      }
      sent.push(patches?.item_rows);
      for (const [id, f] of Object.entries((patches?.item_rows ?? {}) as Record<string, any>)) server[id] = { ...server[id], ...f };
      return {};
    });
    w.make();
    w.bulk();
    await sleep(5);
    w.later();
    await settle(outbox, () => outbox.size === 0 && !!server[N]);
    await sleep(60);
    expect(sent.length).toBe(2);
    expect(server[E]).toEqual({ title: "c" });
  });
});

describe("multi-window outbox seed 147 (914a347): a page stamps after earlier pages' rows from its first write", () => {
  // The first outbox read ran at the first write; a write made before it
  // returned was stamped in the earlier page's range and broadcast so, then
  // restamped, and another window had ordered its own write against the
  // broadcast stamp. The read now runs when the outbox is wired.
  it("a write made after the outbox is wired is stamped after every row already on disk", async () => {
    const realNow = Date.now;
    Date.now = () => 5_000_000;
    try {
      const outbox = new Map<string, OutboxEntry>();
      outbox.set("old", { id: "old", action: "writeB", args: [], patches: { item_rows: { [R]: { color: "z" } } }, ts: 5_000_009, owner: "gone" } as any);
      const p = page(outbox);
      const broadcast: number[] = [];
      p._setActionTee((_n: string, _p: any[], _s: any, meta?: any) => { if (typeof meta?.ts === "number") broadcast.push(meta.ts); });
      await sleep(5);
      p.writeA();
      await sleep(5);
      // The stamp other windows see is the one it keeps.
      expect(broadcast[0]).toBeGreaterThan(5_000_009);
      const mine = [...outbox.values()].find((e) => e.id !== "old")!;
      expect(mine.ts).toBe(broadcast[0]);
    } finally {
      Date.now = realNow;
    }
  });
});

describe("tester F22: a refused write's rollback never brings back a lock an earlier page settled", () => {
  // Edit then undo of one cell; the server refuses both (it deleted the row),
  // the edit on one page and the undo on the next. The undo's lock displaced
  // the edit's. Restoring it on the second refusal brought back a lock whose
  // write the page before had already seen refused: nothing could retire it.
  it("the second refusal leaves the cell unlocked", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const refuse = async () => { throw new Error("Uncaught Error: the row is gone"); };
    const p1 = page(outbox);
    p1._setDispatch(() => new Promise(() => {}));
    p1.setTitle("b");
    p1.setTitle("t0");
    await sleep(5);
    expect(outbox.size).toBe(2);
    p1._clearRuntimeBindings();

    // Page 2 replays the edit and the server refuses it; the page dies
    // before the undo's replay answers.
    const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts);
    const [first, second] = rows;
    let state2: any;
    const p2 = page(outbox, { [R]: { _id: R, title: "t0", color: "c0" } }, [], structuredClone(p1.now().pending ?? {}));
    p2._setDispatch(async (_a: string, _args: any, patches: any) => {
      if (JSON.stringify(patches).includes('"b"')) return refuse();
      return new Promise(() => {});
    });
    await settle(outbox, () => !outbox.has(first!.id));
    expect(outbox.has(first!.id)).toBe(false);
    expect(outbox.has(second!.id)).toBe(true);
    expect(p2.now().pending[`items:${R}:title`]).toMatchObject({ value: "t0" });
    state2 = structuredClone(p2.now().pending ?? {});
    p2._clearRuntimeBindings();

    // Page 3 replays the undo; refused too.
    const p3 = page(outbox, { [R]: { _id: R, title: "t0", color: "c0" } }, [], state2);
    p3._setDispatch(refuse);
    await settle(outbox, () => outbox.size === 0);
    expect(Object.keys(p3.now().pending ?? {}).filter((k) => k.startsWith(`items:${R}:title`))).toEqual([]);
  });
});

describe("tester F26: a trim never brings back a row its owner delivered and removed", () => {
  // Another window's parked row is trimmed on disk when this page delivers a
  // later write of its cells: a read, then a write. The owner can deliver the
  // row and remove it in between; a plain put then wrote it back, and the
  // owner, this page and a window that joined later all sent it again, over
  // the later write.
  for (const atomic of [true, false]) it(`the owner's removal between the trim's read and its write stands (${atomic ? "atomic update" : "put only: another window's row is not rewritten"})`, async () => {
    const outbox = new Map<string, OutboxEntry>();
    const server = makeServer();
    const p = page(outbox);
    p._setDispatch(server.fn);
    await sleep(5);
    // A sibling window parked an older write of the title after this page
    // started; it is that window's to deliver.
    outbox.set("sib", { id: "sib", action: "writeA", args: [], patches: { item_rows: { [R]: { title: "old", color: "a" } } }, ts: Date.now() - 1, owner: "w2" } as any);
    // Storage applies operations in the order they reach it. The sibling
    // delivered its row and issued the removal before this page's write of
    // that row arrived.
    const ownerRemovesFirst = (id: string) => { if (id === "sib") outbox.delete("sib"); };
    let putSib = false;
    p._setOutbox(
      async (e: OutboxEntry) => { if (e.id === "sib") putSib = true; ownerRemovesFirst(e.id); outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
      atomic
        ? async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => {
          ownerRemovesFirst(id);
          const cur = outbox.get(id);
          const next = cur && edit(structuredClone(cur));
          if (next) outbox.set(id, structuredClone(next));
        }
        : undefined,
    );
    p.writeB();
    await settle(outbox, () => server.rows[R]?.title === "new");
    await sleep(20);
    // Atomic: the trim ran after the owner's removal, which stands. Put only:
    // this page never wrote the other window's row at all.
    if (atomic) expect(outbox.has("sib")).toBe(false);
    else expect(putSib).toBe(false);
  });
});

describe("tester F34: a lock the app recorded an acknowledgement on survives the reload sweep", () => {
  // Acknowledged, and waiting for the app's sync-log cursor to pass the
  // acknowledgement's position: no outbox row carries it any more, and the
  // sweep released it as an orphan. A stale push then showed the old value,
  // the user's edit back to the new one sent nothing, and the write was lost.
  for (const landLocksOnAck of [true, false]) it(`the acknowledged lock stays until the app retires it (landLocksOnAck ${landLocksOnAck})`, async () => {
    const outbox = new Map<string, OutboxEntry>();
    const cfg: PlatformConfig = { ...CONFIG, landLocksOnAck };
    let state: any;
    const set = (n: any) => { state = n; };
    const acked = { type: "field", value: false, ts: 1, lock: "earlier.38", ack: [{ s: "log", p: 116 }] };
    const wrapped = mutativeMiddleware(
      () => ({
        items: { [R]: { _id: R, title: "t", done: false } },
        pending: { [`items:${R}:done`]: acked, [`items:${R}:title`]: { type: "field", value: "t", ts: 1, lock: "earlier.39" } },
      }),
      cfg,
      { retryDelays: [], lockManager: null },
    )(set, () => state, { setState: () => {} });
    state = wrapped;
    wrapped._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()],
    );
    wrapped._setDispatch(async () => ({}));
    await sleep(10);
    expect(state.pending[`items:${R}:done`]).toEqual(acked);
    // The lock without one is still swept, as F10 and F23 settle it.
    if (landLocksOnAck) expect(state.pending[`items:${R}:title`]?.landed).toBe(true);
    else expect(state.pending[`items:${R}:title`]).toBeUndefined();
  });
});

describe("mixed versions G4: a refusal stands though dispatch was rebound meanwhile", () => {
  // Offline and back rebinds dispatch while a send is on the wire. Its refusal
  // was taken for a stale binding: its locks stayed over a value the server
  // never took, and a window on an older build that loaded them kept them.
  it("a refused send's lock is released when its outbox is still bound", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox);
    let reject: ((e: any) => void) | undefined;
    p._setDispatch(() => new Promise((_res, rej) => { reject = rej; }));
    p.setTitle("refused");
    await sleep(5);
    // Offline and back: a new dispatch binding, the same outbox.
    p._setDispatch(() => new Promise(() => {}));
    reject!(new Error("Uncaught Error: the row is gone"));
    await sleep(30);
    expect(p.now().pending[`items:${R}:title`]).toBeUndefined();
    expect(p.now().items[R].title).toBe("t0");
    expect(outbox.size).toBe(0);
  });
});

describe("mixed versions G2: a peer's whole row carrying this window's value is not a newer write of it", () => {
  // A window on an older build sends rows whole, its fields not named. A row
  // carrying this window's own unsent value is no write of that field: taken
  // for one, it trimmed this window's parked write and the write went out empty.
  it("the parked write keeps its cell", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const p = page(outbox);
    p._setDispatch(() => Promise.reject(new Error("network down")));
    p.setTitle("mine");
    await sleep(20);
    const before = [...outbox.values()].map((e) => JSON.stringify(e.patches));
    expect(before.join()).toContain("mine");
    p._notePeerWrite([{ key: "items", upserts: [{ _id: R, title: "mine", color: "red" }] }], true);
    await sleep(20);
    expect([...outbox.values()].map((e) => JSON.stringify(e.patches)).join()).toContain("mine");
  });
});

describe("mixed versions G5: an acknowledged row leaves disk before anything else the delivery awaits", () => {
  // The row stayed on disk while its delivery read the outbox to trim older
  // rows; a page killed then left a sendable row, which a window on an older
  // build (it does not read `acked`) sent again over newer writes.
  it("the row is gone while the trim's outbox read is still pending", async () => {
    const outbox = new Map<string, OutboxEntry>();
    outbox.set("other", { id: "other", action: "setTitle", args: [], patches: { item_rows: { [R]: { color: "o" } } }, ts: 1, owner: "gone", acked: true } as any);
    const p = page(outbox);
    let slow = false;
    p._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => { const rows = [...outbox.values()].map((e) => structuredClone(e)); if (slow) await sleep(200); return rows; },
      async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); },
    );
    await settle(outbox, () => !outbox.has("other"));
    outbox.set("other2", { id: "other2", action: "setTitle", args: [], patches: { item_rows: { [R]: { color: "o2" } } }, ts: 2, owner: "gone2" } as any);
    let answer: ((v: any) => void) | undefined;
    p._setDispatch((_a: string, _b: any, patches: any) => JSON.stringify(patches).includes("acked-now") ? new Promise((res) => { answer = res; }) : new Promise(() => {}));
    await sleep(5);
    p.setTitle("acked-now");
    await sleep(5);
    slow = true;
    answer!({});
    await sleep(30);
    expect([...outbox.values()].some((e) => JSON.stringify(e.patches).includes("acked-now"))).toBe(false);
  });
});

describe("mixed versions G5: a drain trims on disk an older row of cells another owner's later row writes", () => {
  // A window on an older build drains rows without trimming them: it sent an
  // older row whole over a later one. The trim is on disk now, where any
  // window's drain reads it. A window's own rows keep their own order (F22).
  it("the older row loses the cell on disk; the later row and the same owner's rows are kept", async () => {
    const outbox = new Map<string, OutboxEntry>();
    outbox.set("old", { id: "old", action: "setTitle", args: [], patches: { item_rows: { [R]: { title: "old", color: "c1" } } }, ts: Date.now() - 2000, owner: "gone1" } as any);
    outbox.set("new", { id: "new", action: "setTitle", args: [], patches: { item_rows: { [R]: { title: "new" } } }, ts: Date.now() - 1000, owner: "gone2" } as any);
    const p = page(outbox);
    p._setDispatch(() => new Promise(() => {}));
    await sleep(40);
    expect(outbox.get("old")?.patches).toEqual({ item_rows: { [R]: { color: "c1" } } });
    expect(outbox.get("new")?.patches).toEqual({ item_rows: { [R]: { title: "new" } } });
  });
});

describe("tester F39: writes of one cell in two windows in the same millisecond keep their real order", () => {
  // Offline, window A writes, then window B writes the same cell, without a
  // relay between them. Both stamps were the wall clock: equal, so neither
  // window's drain could tell which is newer, and A's older value went last.
  // Every window mints stamps past a clock the origin's windows share
  // (localStorage in a browser), so B's stamp is after A's.
  it("the older write is trimmed by the window that holds it, and the newer one lands", async () => {
    const realNow = Date.now;
    Date.now = () => 7_000_000;
    try {
      const outbox = new Map<string, OutboxEntry>();
      let shared = 0;
      const clock = { read: () => shared, write: (ts: number) => { shared = ts; } };
      const server: string[] = [];
      const mk = () => {
        let state: any;
        const set = (n: any) => { state = n; };
        const w = mutativeMiddleware(
          () => ({ items: { [R]: { _id: R, title: "t0", color: "c0" } }, pending: {}, setTitle: action(function (this: any, t: string) { this.items[R].title = t; }), setColor: action(function (this: any, c: string) { this.items[R].color = c; }) }),
          CONFIG,
          { retryDelays: [], lockManager: null, stampClock: clock },
        )(set, () => state, { setState: () => {} });
        state = w;
        (w as any).now = () => state;
        w._setOutbox(
          async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
          async (id: string) => { outbox.delete(id); },
          async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
          async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); },
        );
        return w;
      };
      const offline = async () => { throw new Error("network down"); };
      const a = mk();
      const b = mk();
      a._setDispatch(offline);
      b._setDispatch(offline);
      // Each window has parked a write already, so its first read of the
      // outbox (the floor its stamps start past) is behind it.
      a.setColor("a");
      b.setColor("b");
      await sleep(20);
      a.setTitle("one");
      await sleep(10);
      b.setTitle("three");
      await sleep(10);
      // B reconnects first; its send is still on the wire when A drains.
      let releaseB!: () => void;
      b._setDispatch(async (_x: string, _y: any, patches: any) => { const t = patches?.item_rows?.[R]?.title; if (t !== undefined) server.push(t); await new Promise<void>((r) => { releaseB = r; }); return {}; });
      b._drainOutbox();
      await sleep(10);
      a._setDispatch(async (_x: string, _y: any, patches: any) => { const t = patches?.item_rows?.[R]?.title; if (t !== undefined) server.push(t); return {}; });
      a._drainOutbox();
      await sleep(20);
      releaseB?.();
      await settle(outbox, () => outbox.size === 0);
      expect(server[server.length - 1]).toBe("three");
      expect(server).not.toContain("one");
    } finally {
      Date.now = realNow;
    }
  });
});

describe("tester F39: the origin's stamp clock", () => {
  it("storage that throws leaves stamps per window, writes still go to the outbox, and the failure is reported once", async () => {
    const real = (globalThis as any).localStorage;
    (globalThis as any).localStorage = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    try {
      const errors: unknown[] = [];
      const clock = defaultStampClock("t-throw", (e) => errors.push(e));
      expect(clock).not.toBeNull();
      const outbox = new Map<string, OutboxEntry>();
      let state: any;
      const set = (n: any) => { state = n; };
      const w = mutativeMiddleware(
        () => ({ items: { [R]: { _id: R, title: "t0" } }, pending: {}, setTitle: action(function (this: any, t: string) { this.items[R].title = t; }) }),
        CONFIG,
        { retryDelays: [], lockManager: null, stampClock: clock },
      )(set, () => state, { setState: () => {} });
      state = w;
      w._setOutbox(async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); }, async (id: string) => { outbox.delete(id); }, async () => [...outbox.values()]);
      w._setDispatch(() => new Promise(() => {}));
      w.setTitle("a");
      w.setTitle("b");
      await sleep(20);
      const stamps = [...outbox.values()].map((e) => e.ts).sort();
      expect(stamps.length).toBe(2);
      expect(stamps[1]).toBeGreaterThan(stamps[0]);
      expect(errors.length).toBe(1);
    } finally {
      (globalThis as any).localStorage = real;
    }
  });

  it("no storage at all means no shared clock", () => {
    const real = (globalThis as any).localStorage;
    delete (globalThis as any).localStorage;
    try {
      expect(defaultStampClock("t-none")).toBeNull();
    } finally {
      (globalThis as any).localStorage = real;
    }
  });

  it("a stored stamp more than a second past the wall clock is not trusted", () => {
    const real = (globalThis as any).localStorage;
    const m = new Map<string, string>();
    (globalThis as any).localStorage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
    try {
      const clock = defaultStampClock("t-lead")!;
      clock.write(Date.now() + 5 * STAMP_CLOCK_MAX_LEAD_MS);
      expect(clock.read()).toBe(0);
      const near = Date.now() + 10;
      clock.write(near);
      expect(clock.read()).toBe(near);
    } finally {
      (globalThis as any).localStorage = real;
    }
  });

  it("two rows of one cell with one stamp: every window keeps the same one (the larger outbox id)", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const ts = Date.now() - 1000;
    outbox.set("row-a", { id: "row-a", action: "setTitle", args: [], patches: { item_rows: { [R]: { title: "one", color: "c" } } }, ts, owner: "gone-1" } as any);
    outbox.set("row-b", { id: "row-b", action: "setTitle", args: [], patches: { item_rows: { [R]: { title: "two" } } }, ts, owner: "gone-2" } as any);
    const p = page(outbox);
    p._setDispatch(() => new Promise(() => {}));
    await sleep(40);
    expect(outbox.get("row-a")?.patches).toEqual({ item_rows: { [R]: { color: "c" } } });
    expect(outbox.get("row-b")?.patches).toEqual({ item_rows: { [R]: { title: "two" } } });
  });
});

describe("P10 part 1: a pending delete trims an earlier queued create of the same row", () => {
  // A page queued a create of a row, then its delete, and died. The next page
  // drains both: the create must not bring the row back after the user deleted
  // it, so it goes out without that row (or not at all), and the delete goes.
  it("the replayed create goes out without the deleted row", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const N = "d".repeat(32);
    const mk = () => {
      let state: any;
      const set = (n: any) => { state = n; };
      const w = mutativeMiddleware(
        () => ({
          items: {} as Record<string, any>,
          pending: {},
          make: action(function (this: any) { this.items[N] = { _id: N, title: "new" }; }),
          drop: action(function (this: any) { delete this.items[N]; }),
        }),
        CONFIG,
        { retryDelays: [], lockManager: null, stampClock: null },
      )(set, () => state, { setState: () => {} });
      state = w;
      w._setOutbox(
        async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
        async (id: string) => { outbox.delete(id); },
        async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
        async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); },
      );
      return w;
    };
    const p1 = mk();
    p1._setDispatch(async () => { throw new Error("network down"); });
    p1.make();
    await sleep(5);
    p1.drop();
    await sleep(20);
    expect(outbox.size).toBe(2);
    p1._clearRuntimeBindings();

    const sent: Array<{ action: string; patches: any }> = [];
    const p2 = mk();
    p2._setDispatch(async (a: string, _args: any, patches: any) => { sent.push({ action: a, patches }); return {}; });
    await settle(outbox, () => outbox.size === 0);
    const make = sent.find((x) => x.action === "make");
    const drop = sent.find((x) => x.action === "drop");
    expect(drop).toBeDefined();
    // The create either does not go out, or goes out without the row.
    if (make) expect(JSON.stringify(make.patches ?? {})).not.toContain(N);
    expect(sent.map((x) => x.action).filter((a) => a === "make").length).toBeLessThanOrEqual(1);
  });
});
