// E1 100758: a window that adopts another page's parked rows (an in-place
// promote, whose store is the follower's and never held the dead host's
// locks) protects their cells the way a fresh page does from disk: until the
// adopted send lands, a server push does not roll the cell back, and the
// user's next write of it is a real write, sent after the adopted one.
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, createReplicationHost, sync, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const A = "a".repeat(32);
const KEY = `items:${A}:title`;
const CONFIG: PlatformConfig = {
  dbName: "adopted-locks",
  dbVersion: 1,
  landLocksOnAck: false,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function promoted() {
  const platform = createLocalFirstStore<any>(CONFIG, () => ({
    items: {},
    pending: {},
    rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }), { retryDelays: [], lockManager: null, stampClock: null });
  const store = platform.useStore;
  // The follower's store: the row as the host showed it, and no lock.
  store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 1 } }, pending: {} } as any);
  // The dead host's parked edit of the row, on disk.
  const outbox = new Map<string, OutboxEntry>();
  const ts = Date.now() - 1000;
  outbox.set("dead-1", {
    id: "dead-1", action: "rename", args: [A, "c"], ts, owner: "dead-host",
    patches: { item_rows: { [A]: { title: "c" } } },
    locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "c", ts, lock: "dead.3", prior: "a", hadPrior: true }],
  } as any);
  store.getState()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
  );
  return { store, outbox };
}

describe("E1 100758: an adopted parked row's lock protects its cell", () => {
  it("a server push does not roll the adopted cell back while its send is out", async () => {
    const { store } = promoted();
    const sent: string[] = [];
    store.getState()._setDispatch((a: string) => { sent.push(a); return new Promise(() => {}); });
    await sleep(20);
    expect(sent).toEqual(["rename"]);
    expect(store.getState().pending[KEY]).toMatchObject({ value: "c", lock: "dead.3", base: "a" });
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    expect(store.getState().items[A].title).toBe("c");
  });

  it("the user's write of the cell after adoption is sent after the adopted one, and lands last", async () => {
    const { store } = promoted();
    const sent: Array<{ a: string; p: any }> = [];
    let release!: () => void;
    const first = new Promise<void>((r) => { release = r; });
    store.getState()._setDispatch(async (a: string, _args: any, p: any) => { sent.push({ a, p }); if (sent.length === 1) await first; return {}; });
    await sleep(20);
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    store.getState().rename(A, "a");
    release();
    await sleep(40);
    expect(sent.map((s) => s.p?.item_rows?.[A]?.title)).toEqual(["c", "a"]);
  });

  it("a promote while this window's own drain waits on a send still adopts the dead host's rows at once", async () => {
    const B = "b".repeat(32);
    const held = new Set<string>(["platform-outbox-owner:dead-host"]);
    const lockManager = {
      request: (name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
        if (opts?.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
        held.add(name);
        return Promise.resolve(cb({ name }));
      },
      query: async () => ({ held: [...held].map((name) => ({ name })) }),
    };
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 1 }, [B]: { _id: B, title: "b0", updated_at: 1 } }, pending: {} } as any);
    const outbox = new Map<string, OutboxEntry>();
    const ts = Date.now() - 1000;
    // The host's held edit of A, on disk under its live owner.
    outbox.set("dead-1", {
      id: "dead-1", action: "rename", args: [A, "c"], ts, owner: "dead-host",
      patches: { item_rows: { [A]: { title: "c" } } },
      locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "c", ts, lock: "dead.3", prior: "a", hadPrior: true }],
    } as any);
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    // This window's own write goes out and is never answered: its drain waits on it.
    store.getState()._setDispatch(async () => { throw new Error("network down"); });
    store.getState().rename(B, "mine");
    await sleep(20);
    store.getState()._setDispatch(() => new Promise(() => {}));
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    // The host dies; this window takes the role and drains, as promoteToHost does.
    held.delete("platform-outbox-owner:dead-host");
    store.getState()._drainOutbox();
    await sleep(20);
    expect(store.getState().pending[KEY]).toMatchObject({ value: "c", lock: "dead.3" });
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    expect(store.getState().items[A].title).toBe("c");
  });

  it("an adopted lock that yielded to a newer peer write is not planted again by a later drain (rc12-cand-100758-replant)", async () => {
    const { store } = promoted();
    store.getState()._setDispatch(() => new Promise(() => {}));
    await sleep(20);
    expect(store.getState().pending[KEY]).toMatchObject({ lock: "dead.3" });
    // A newer peer write of the cell supersedes it here: the lock yields, the peer's value shows.
    store.setState({ items: { [A]: { ...store.getState().items[A], title: "a" } }, pending: {} } as any);
    store.getState()._drainOutbox();
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("a");
  });

  it("adoption plants nothing over a cell a newer peer write already holds (F44 rule 1)", async () => {
    const { store } = promoted();
    // The host's newer write of the cell reaches this window before it adopts.
    store.getState()._notePeerWrite([{ key: "items", fields: { [A]: { title: "a" } }, locks: { [A]: { title: "host.9" } }, ts: Date.now() }], true);
    store.setState({ items: { [A]: { ...store.getState().items[A], title: "a" } } } as any);
    store.getState()._setDispatch(() => new Promise(() => {}));
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("a");
  });
});

// F44 rule 2: a dead page's row has one sender. The window holding that dead
// owner's adoption lock (the first to drain once the owner's lock is gone)
// adopts and sends its rows; every other live window leaves them.
describe("F44: one adopter per dead owner", () => {
  it("two live windows draining the same dead page's row send it once", async () => {
    const held = new Set<string>();
    const lockManager = {
      request: (name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => Promise<unknown> | unknown) => {
        if (opts?.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
        held.add(name);
        return Promise.resolve(cb({ name }));
      },
      query: async () => ({ held: [...held].map((name) => ({ name })) }),
    };
    const outbox = new Map<string, OutboxEntry>();
    const ts = Date.now() - 1000;
    outbox.set("dead-1", {
      id: "dead-1", action: "rename", args: [A, "c"], ts, owner: "dead-host",
      patches: { item_rows: { [A]: { title: "c" } } },
      locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "c", ts, lock: "dead.3", prior: "a", hadPrior: true }],
    } as any);
    const sent: string[] = [];
    const windows = [0, 1].map((w) => {
      const platform = createLocalFirstStore<any>(CONFIG, () => ({
        items: {},
        pending: {},
        rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
      }), { retryDelays: [], lockManager, stampClock: null });
      const store = platform.useStore;
      store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 1 } }, pending: {} } as any);
      store.getState()._setOutbox(
        async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
        async (id: string) => { outbox.delete(id); },
        async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
      );
      return { w, store };
    });
    for (const { w, store } of windows) store.getState()._setDispatch(async (a: string) => { sent.push(`${a}@w${w}`); await sleep(5); return {}; });
    await sleep(60);
    expect(sent.filter((x) => x.startsWith("rename"))).toHaveLength(1);
  });

  it("a hidden window gives a dead page's rows back after its pass, so a window in front sends them", async () => {
    const g = globalThis as any;
    const savedDoc = g.document;
    g.document = { visibilityState: "hidden", addEventListener: () => {} };
    try {
      const held = new Map<string, number>();
      let next = 0;
      const lockManager = {
        request: (name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
          if (opts?.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
          const me = ++next;
          held.set(name, me);
          return Promise.resolve(cb({ name })).finally(() => { if (held.get(name) === me) held.delete(name); });
        },
        query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
      };
      const outbox = new Map<string, OutboxEntry>();
      const ts = Date.now() - 1000;
      outbox.set("dead-1", {
        id: "dead-1", action: "rename", args: [A, "c"], ts, owner: "dead-host",
        patches: { item_rows: { [A]: { title: "c" } } },
        locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "c", ts, lock: "dead.3", prior: "a", hadPrior: true }],
      } as any);
      const make = () => {
        const platform = createLocalFirstStore<any>(CONFIG, () => ({
          items: {},
          pending: {},
          rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
        }), { retryDelays: [], lockManager, stampClock: null });
        const store = platform.useStore;
        store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 1 } }, pending: {} } as any);
        store.getState()._setOutbox(
          async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
          async (id: string) => { outbox.delete(id); },
          async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
        );
        return store;
      };
      // The hidden window adopts first; its send fails, so the row stays.
      const hidden = make();
      hidden.getState()._setDispatch(async () => { throw new Error("network down"); });
      await sleep(30);
      expect(outbox.has("dead-1")).toBe(true);
      // A window in front drains next: it can take the rows.
      g.document.visibilityState = "visible";
      const front = make();
      const sent: string[] = [];
      front.getState()._setDispatch(async (a: string) => { sent.push(a); return {}; });
      await sleep(30);
      expect(sent).toEqual(["rename"]);
    } finally {
      if (savedDoc === undefined) delete g.document; else g.document = savedDoc;
    }
  });

  it("hiding a window while its drain has an adopted row on the wire keeps the lock until that send settles (s5-hide / s5-freeze)", async () => {
    const g = globalThis as any;
    const savedDoc = g.document;
    const listeners = new Map<string, Array<() => void>>();
    g.document = { visibilityState: "visible", addEventListener: (t: string, f: () => void) => { listeners.set(t, [...(listeners.get(t) ?? []), f]); } };
    try {
      const held = new Map<string, number>();
      let next = 0;
      const lockManager = {
        request: (name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
          if (opts?.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
          const me = ++next;
          held.set(name, me);
          return Promise.resolve(cb({ name })).finally(() => { if (held.get(name) === me) held.delete(name); });
        },
        query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
      };
      const outbox = new Map<string, OutboxEntry>();
      const ts = Date.now() - 1000;
      outbox.set("dead-1", {
        id: "dead-1", action: "rename", args: [A, "c"], ts, owner: "dead-host",
        patches: { item_rows: { [A]: { title: "c" } } },
        locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "c", ts, lock: "dead.3", prior: "a", hadPrior: true }],
      } as any);
      const make = () => {
        const platform = createLocalFirstStore<any>(CONFIG, () => ({
          items: {},
          pending: {},
          rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
        }), { retryDelays: [], lockManager, stampClock: null });
        const store = platform.useStore;
        store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 1 } }, pending: {} } as any);
        store.getState()._setOutbox(
          async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
          async (id: string) => { outbox.delete(id); },
          async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
        );
        return store;
      };
      const sent: string[] = [];
      let answer!: () => void;
      const first = make();
      first.getState()._setDispatch((a: string) => { sent.push(`first:${a}`); return new Promise((r) => { answer = () => r({}); }); });
      await sleep(30);
      expect(sent).toEqual(["first:rename"]);
      // Hidden (and frozen) with the send unanswered.
      g.document.visibilityState = "hidden";
      for (const t of ["visibilitychange", "freeze"]) for (const f of listeners.get(t) ?? []) f();
      const second = make();
      second.getState()._setDispatch(async (a: string) => { sent.push(`second:${a}`); return {}; });
      await sleep(30);
      expect(sent).toEqual(["first:rename"]);
      answer();
      await sleep(30);
      expect(sent).toEqual(["first:rename"]);
      expect(outbox.has("dead-1")).toBe(false);
    } finally {
      if (savedDoc === undefined) delete g.document; else g.document = savedDoc;
    }
  });

  it("an adopted row's value goes out to followers named held, never as the server's (sweep 993 S1)", async () => {
    const { store } = promoted();
    store.setState({ items: { [A]: { _id: A, title: "a", updated_at: 1 } } } as any);
    const posted: any[] = [];
    const host = createReplicationHost({
      hostId: "h",
      channel: { post: (m: any) => posted.push(m), onMessage: () => () => {} },
      getState: () => store.getState(),
      replicatedKeys: ["items"],
      isCollectionKey: (k: string) => k === "items",
      applyUpdates: () => {},
    });
    store.getState()._setIDBWrite((p: any[], st: any, meta: any) => host.tee(p, st, meta));
    store.getState()._setDispatch(() => new Promise(() => {}));
    await sleep(30);
    expect(store.getState().items[A].title).toBe("c");
    const rows = posted.flatMap((m) => (m.updates ?? []).filter((u: any) => u.key === "items" && u.upserts?.some((r: any) => r._id === A && r.title === "c")));
    expect(rows.length).toBeGreaterThan(0);
    for (const u of rows) expect(u.held?.[A]).toContain("title");
    host.stop();
  });

  it("an adopted dead page's older write goes out without a cell a live window's newer queued row writes (sweep 486)", async () => {
    const held = new Map<string, number>();
    let next = 0;
    const lockManager = {
      request: (name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
        if (opts?.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
        const me = ++next;
        held.set(name, me);
        return Promise.resolve(cb({ name })).finally(() => { if (held.get(name) === me) held.delete(name); });
      },
      query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
    };
    // The live follower holds its owner lock.
    held.set("platform-outbox-owner:live-follower", -1);
    const outbox = new Map<string, OutboxEntry>();
    const ts = Date.now() - 1000;
    const row = (id: string, owner: string, v: string, t: number, lock: string) => ({
      id, action: "rename", args: [A, v], ts: t, owner,
      patches: { item_rows: { [A]: { title: v } } },
      locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: v, ts: t, lock, prior: "a", hadPrior: true }],
    }) as any;
    outbox.set("dead-1", row("dead-1", "dead-host", "c", ts, "dead.1"));
    outbox.set("live-2", row("live-2", "live-follower", "d", ts + 10, "live.2"));
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    }), { retryDelays: [], lockManager, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "d", updated_at: 1 } }, pending: {} } as any);
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    const sent: any[] = [];
    store.getState()._setDispatch(async (a: string, _args: any, p: any) => { sent.push({ a, p }); return {}; });
    await sleep(40);
    // The live follower's row is its own to send; the dead page's older title must not go out over it.
    for (const x of sent) expect(x.p?.item_rows?.[A]?.title).not.toBe("c");
  });

  it("an adopted dead page's array-element write still goes out under this window's newer element write of the same array (note/tag 235)", async () => {
    // The dead page pushed "p" (tags.0); this window, offline, then pushed "q" (tags.1).
    const outbox = new Map<string, OutboxEntry>();
    const ts = Date.now() - 1000;
    outbox.set("dead-1", {
      id: "dead-1", action: "pushTag", args: [A, "p"], ts, owner: "dead-host",
      patches: { item_rows: { [A]: { tags: { 0: "p" } } } },
      locks: [{ key: `items:${A}:tags`, storeKey: "items", recordId: A, field: "tags", value: ["p"], ts, lock: "dead.7", prior: [], hadPrior: true }],
    } as any);
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      pushTag: action(function (this: any, id: string, tag: string) { this.items[id].tags.push(tag); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "a", tags: ["p"], updated_at: 1 } }, pending: {} } as any);
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    store.getState().pushTag(A, "q");
    await sleep(20);
    const sent: any[] = [];
    store.getState()._setDispatch(async (a: string, _args: any, p: any) => { sent.push({ a, tags: p?.item_rows?.[A]?.tags }); return {}; });
    store.getState()._drainOutbox();
    await sleep(60);
    const pushes = sent.filter((x) => x.a === "pushTag").map((x) => x.tags);
    expect(pushes).toEqual([{ 0: "p" }, { 1: "q" }]);
  });

  for (const [label, write, expected] of [
    ["an element push (note/tag 198)", (st: any) => st.pushTag(A, "q"), { 0: "q" }],
    ["a whole-array write (note/tag 75)", (st: any) => st.setTags(A, ["q"]), ["q"]],
  ] as const) {
    it(`a parked write of an array still goes out after a peer's relayed write of that array: ${label}`, async () => {
      // A relay shows the peer's whole array, not whether its write was one
      // element (a push) or the whole field, so it supersedes no write of it.
      const outbox = new Map<string, OutboxEntry>();
      const platform = createLocalFirstStore<any>(CONFIG, () => ({
        items: {},
        pending: {},
        pushTag: action(function (this: any, id: string, tag: string) { this.items[id].tags.push(tag); }),
        setTags: action(function (this: any, id: string, tags: string[]) { this.items[id].tags = tags; }),
      }), { retryDelays: [], lockManager: null, stampClock: null });
      const store = platform.useStore;
      store.setState({ items: { [A]: { _id: A, title: "a", tags: [], updated_at: 1 } }, pending: {} } as any);
      store.getState()._setOutbox(
        async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
        async (id: string) => { outbox.delete(id); },
        async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
      );
      write(store.getState());
      await sleep(20);
      // A peer pushed "p" after seeing this window's write.
      store.getState()._notePeerWrite([{ key: "items", upserts: [{ _id: A, title: "a", tags: ["q", "p"], updated_at: 1 }], wrote: { [A]: ["tags"] } }] as any, true);
      await sleep(20);
      const sent: any[] = [];
      store.getState()._setDispatch(async (a: string, _args: any, p: any) => { sent.push(p?.item_rows?.[A]?.tags); return {}; });
      store.getState()._drainOutbox();
      await sleep(60);
      expect(sent).toContainEqual(expected);
    });
  }

  it("a live element push whose first attempt fails after a newer push of the same array is still sent (note/tag 235)", async () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      pushTag: action(function (this: any, id: string, tag: string) { this.items[id].tags.push(tag); }),
    }), { retryDelays: [20], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "a", tags: [], updated_at: 1 } }, pending: {} } as any);
    const outbox = new Map<string, OutboxEntry>();
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    const landed: any[] = [];
    let failFirst: ((e: Error) => void) | null = null;
    store.getState()._setDispatch((_a: string, _args: any, p: any) => {
      const tags = p?.item_rows?.[A]?.tags;
      if (!failFirst && tags?.[0] === "q") return new Promise((_r, rej) => { failFirst = rej; });
      landed.push(tags);
      return Promise.resolve({});
    });
    store.getState().pushTag(A, "q");
    await sleep(5);
    store.getState().pushTag(A, "p");
    await sleep(5);
    failFirst!(new Error("network down"));
    await sleep(120);
    store.getState()._drainOutbox();
    await sleep(60);
    expect(landed).toContainEqual({ 0: "q" });
  });

  it("two adopted rows writing one cell plant the newer write's lock and value, not the older's (note/tag 13 PROMOTE, p13)", async () => {
    // The dead page wrote the title "c" and then "d"; its own lock map held "d".
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    // The follower showed the dead host's newest value, with no lock of its own.
    store.setState({ items: { [A]: { _id: A, title: "d", updated_at: 1 } }, pending: {} } as any);
    const outbox = new Map<string, OutboxEntry>();
    const ts = Date.now() - 1000;
    const row = (id: string, v: string, prior: string, t: number, lock: string) => ({
      id, action: "rename", args: [A, v], ts: t, owner: "dead-host",
      patches: { item_rows: { [A]: { title: v } } },
      locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: v, ts: t, lock, prior, hadPrior: true }],
    }) as any;
    outbox.set("dead-1", row("dead-1", "c", "a", ts, "dead.3"));
    // The later write was queued behind the earlier one, as the page sends them.
    outbox.set("dead-2", { ...row("dead-2", "d", "c", ts + 10, "dead.5"), after: ["dead-1"] });
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    // No dispatch: the window is promoted while offline (the promote drains).
    store.getState()._drainOutbox();
    await sleep(30);
    expect(store.getState().items[A].title).toBe("d");
    expect(store.getState().pending[KEY]?.lock).toBe("dead.5");
    // The newer lock yields (an echo of its value retired it); a later drain
    // still plants nothing older over the cell.
    store.setState({ pending: {} } as any);
    store.getState()._drainOutbox();
    await sleep(30);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("d");
  });

  it("an adopted row a later write trimmed plants no lock for the cell it no longer sends (soak 100209)", async () => {
    // A later write of the title was delivered and took the title out of this
    // row on disk; the row still carries its lock.
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "d", updated_at: 2 } }, pending: {} } as any);
    const outbox = new Map<string, OutboxEntry>();
    const ts = Date.now() - 1000;
    outbox.set("dead-1", {
      id: "dead-1", action: "rename", args: [A, "c"], ts, owner: "dead-host",
      patches: undefined,
      locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "c", ts, lock: "dead.3", prior: "a", hadPrior: true }],
    } as any);
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    store.getState()._drainOutbox();
    await sleep(30);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("d");
  });

  it("a reloaded page settles its own lock when the earlier page's row was trimmed of that cell (soak 100209, boot)", async () => {
    // The earlier page wrote "c"; a later write took the title out of its row
    // on disk. The lock map from disk still holds "c" over the row.
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    const ts = Date.now() - 1000;
    store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 2 } }, pending: { [KEY]: { type: "field", value: "c", ts, lock: "dead.3", base: "a" } } } as any);
    const outbox = new Map<string, OutboxEntry>();
    outbox.set("dead-1", {
      id: "dead-1", action: "rename", args: [A, "c"], ts, owner: "dead-host",
      patches: undefined,
      locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "c", ts, lock: "dead.3", prior: "a", hadPrior: true }],
    } as any);
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    store.getState()._setDispatch(() => new Promise(() => {}));
    await sleep(30);
    // An orphan now: released, so the server's next push shows what it holds.
    expect(store.getState().pending[KEY]).toBeUndefined();
    store.getState().syncItems([{ _id: A, title: "d", updated_at: 3 }]);
    expect(store.getState().items[A].title).toBe("d");
  });

  it("a refused re-send of an earlier page's write that did land converges on the server's push (soak 100230, the copy landed)", async () => {
    // The earlier page's "c" landed (the server moved to version 3) before
    // this page re-sent it; the re-sent copy is refused.
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    const ts = Date.now() - 1000;
    store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 2 } }, pending: { [KEY]: { type: "field", value: "c", ts, lock: "dead.3", base: "a" } } } as any);
    const outbox = new Map<string, OutboxEntry>();
    outbox.set("dead-1", {
      id: "dead-1", action: "rename", args: [A, "c"], ts, owner: "dead-host",
      patches: { item_rows: { [A]: { title: "c" } } },
      locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "c", ts, lock: "dead.3", prior: "a", hadPrior: true }],
    } as any);
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    store.getState()._setDispatch(async () => { throw new Error("Uncaught Error: refused"); });
    await sleep(60);
    expect(store.getState().pending[KEY]).toBeUndefined();
    // The landed copy's change reaches this window as a newer version.
    store.getState().syncItems([{ _id: A, title: "c", updated_at: 3 }]);
    expect(store.getState().items[A].title).toBe("c");
  });

  it("a refused re-send of an earlier page's write that never landed ends showing the server's value with no further push (soak 100230, the server unchanged)", async () => {
    // The earlier page's "c" never reached the server, which still holds "a";
    // the refusal changes nothing there, so no push follows.
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    const ts = Date.now() - 1000;
    store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 2 } }, pending: { [KEY]: { type: "field", value: "c", ts, lock: "dead.3", base: "a" } } } as any);
    const outbox = new Map<string, OutboxEntry>();
    outbox.set("dead-1", {
      id: "dead-1", action: "rename", args: [A, "c"], ts, owner: "dead-host",
      patches: { item_rows: { [A]: { title: "c" } } },
      locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "c", ts, lock: "dead.3", prior: "a", hadPrior: true }],
    } as any);
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    store.getState()._setDispatch(async () => { throw new Error("Uncaught Error: refused"); });
    await sleep(60);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("a");
  });

  it("the landed version pushed, then the inherited re-send refused, no further writes: the row ends on the server's value (soak 100230, order)", async () => {
    // The earlier page's "c" landed (version 3); its push reaches this window
    // while the re-sent copy is out, and the copy is refused after it.
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    const ts = Date.now() - 1000;
    store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 2 } }, pending: { [KEY]: { type: "field", value: "c", ts, lock: "dead.3", base: "a" } } } as any);
    const outbox = new Map<string, OutboxEntry>();
    outbox.set("dead-1", {
      id: "dead-1", action: "rename", args: [A, "c"], ts, owner: "dead-host",
      patches: { item_rows: { [A]: { title: "c" } } },
      locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "c", ts, lock: "dead.3", prior: "a", hadPrior: true }],
    } as any);
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    let refuse: ((e: Error) => void) | null = null;
    store.getState()._setDispatch(() => new Promise((_r, rej) => { refuse = rej; }));
    await sleep(30);
    expect(refuse).not.toBeNull();
    store.getState().syncItems([{ _id: A, title: "c", updated_at: 3 }]);
    refuse!(new Error("Uncaught Error: refused"));
    await sleep(60);
    expect(store.getState().items[A].title).toBe("c");
  });

  it("a retry trimmed of a cell a later write owns settles its lock, so the window shows the server's value (soak 823)", async () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [20], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 1 } }, pending: {} } as any);
    const outbox = new Map<string, OutboxEntry>();
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    let calls = 0;
    store.getState()._setDispatch(async () => { if (++calls === 1) throw new Error("network down"); return {}; });
    store.getState().rename(A, "draft");
    // Another window's newer write of the title, on disk before this send retries.
    const ts = Date.now() + 1000;
    outbox.set("peer-2", {
      id: "peer-2", action: "rename", args: [A, "a"], ts, owner: "peer-window",
      patches: { item_rows: { [A]: { title: "a" } } },
      locks: [{ key: KEY, storeKey: "items", recordId: A, field: "title", value: "a", ts, lock: "peer.2", prior: "draft", hadPrior: true }],
    } as any);
    store.getState()._drainOutbox();
    await sleep(120);
    // The server holds the newer write; its push shows it.
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    expect(store.getState().items[A].title).toBe("a");
  });

  it("an acknowledged send settles the locks of cells another window's trim took out of its row (soak 823b)", async () => {
    const B = "b".repeat(32);
    const KEY_B = `items:${B}:title`;
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      retitle: action(function (this: any, ids: string[], title: string) { for (const id of ids) this.items[id].title = title; }),
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 1 }, [B]: { _id: B, title: "c", updated_at: 1 } }, pending: {} } as any);
    const outbox = new Map<string, OutboxEntry>();
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    // Offline: the edit of both rows parks.
    store.getState().retitle([A, B], "final");
    await sleep(20);
    expect(store.getState().pending[KEY_B]?.value).toBe("final");
    // Another window's newer write of B was acknowledged, and its trim took
    // B, with B's lock, out of this row on disk.
    for (const [id, e] of outbox) {
      const patches = structuredClone(e.patches);
      delete patches.item_rows[B];
      outbox.set(id, { ...e, patches, locks: (e.locks ?? []).filter((l: any) => l.recordId !== B) });
    }
    store.getState()._setDispatch(async () => ({}));
    store.getState()._drainOutbox();
    await sleep(60);
    // The server holds the other window's value for B; its push shows it.
    store.getState().syncItems([{ _id: B, title: "a", updated_at: 2 }]);
    expect(store.getState().items[B].title).toBe("a");
  });

  it("a drained row another window's trim emptied settles its locks, though the trim took them off the disk row (soak 823c)", async () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      retitle: action(function (this: any, ids: string[], title: string) { for (const id of ids) this.items[id].title = title; }),
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 1 } }, pending: {} } as any);
    const outbox = new Map<string, OutboxEntry>();
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    // Offline: the edit parks.
    store.getState().retitle([A], "final");
    await sleep(20);
    expect(store.getState().pending[KEY]?.value).toBe("final");
    // Another window's newer write of the cell was acknowledged, and its trim
    // took every cell, with their locks, out of this row on disk.
    for (const [id, e] of outbox) outbox.set(id, { ...e, patches: undefined, locks: [] });
    // The drain's send is still unanswered when the server's push arrives.
    store.getState()._setDispatch(() => new Promise(() => {}));
    store.getState()._drainOutbox();
    await sleep(60);
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("a");
  });

  it("an acknowledged send keeps its lock on a field it never sends, until the echo", async () => {
    // A field the dispatch table does not carry (the daemon's own status on a
    // session row): the write holds it locally until another source echoes it.
    const config: PlatformConfig = { ...CONFIG, registry: { ...CONFIG.registry, items: { ...CONFIG.registry.items, dispatchTable: { table: "item_rows", kind: "collection", fields: ["title"] } } } };
    const platform = createLocalFirstStore<any>(config, () => ({
      items: {},
      pending: {},
      stop: action(function (this: any, id: string) { this.items[id].status = "idle"; this.items[id].title = "stopped"; }),
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [A]: { _id: A, title: "c", status: "working", updated_at: 1 } }, pending: {} } as any);
    store.getState()._setDispatch(async () => ({}));
    store.getState().stop(A);
    await sleep(20);
    store.getState().syncItems([{ _id: A, title: "stopped", status: "working", updated_at: 2 }]);
    expect(store.getState().items[A].status).toBe("idle");
    store.getState().syncItems([{ _id: A, title: "stopped", status: "idle", updated_at: 3 }]);
    expect(store.getState().pending[`items:${A}:status`]).toBeUndefined();
  });

  it("a window promoted while offline adopts the dead host's rows at once, before any dispatch is bound (note/tag 3)", async () => {
    const { store } = promoted();
    // No dispatch: offline. The promote drains, as promoteToHost does.
    store.getState()._drainOutbox();
    await sleep(20);
    expect(store.getState().pending[KEY]).toMatchObject({ value: "c", lock: "dead.3" });
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    expect(store.getState().items[A].title).toBe("c");
  });

  it("a new host puts a dead host's relayed own cell back to its base without the row version, so the server's push repairs a stale base (note/tag 80)", async () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    // The old host relays the row at the server's version 2 with "c", naming
    // the cell its own unconfirmed write over base "a". That base predates the
    // server's word: version 2 already holds "c" (its acknowledgement went to
    // a page that died).
    store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 2 } }, pending: {} } as any);
    store.getState()._noteRelayedRows([{ key: "items", upserts: [{ _id: A, title: "c", updated_at: 2 }], held: { [A]: ["title"] }, heldBase: { [A]: { title: "a" } }, heldOwn: { [A]: ["title"] } } as any]);
    // The old host dies; this window takes the host role (F46).
    store.getState()._noteBecameHost();
    expect(store.getState().items[A].title).toBe("a");
    // The server's push of the row, at the version it already had.
    store.getState().syncItems([{ _id: A, title: "c", updated_at: 2 }]);
    expect(store.getState().items[A].title).toBe("c");
  });

  it("adoption plants nothing over a cell showing a peer's newer relayed unconfirmed write (outboxwide 199)", async () => {
    const { store } = promoted();
    // A relay from the host: the cell is held under another window's newer write.
    store.setState({ items: { [A]: { _id: A, title: "h", updated_at: 1 } } } as any);
    store.getState()._noteRelayedRows([{ key: "items", upserts: [{ _id: A, title: "h", updated_at: 1 }], held: { [A]: ["title"] }, heldBase: { [A]: { title: "a" } }, ts: Date.now() } as any]);
    store.getState()._drainOutbox();
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("h");
  });
});

// A host's adopted lock whose row will never send its cell again is settled on
// the next server push (soak 101914): the row was delivered by another page
// (gone from disk, its answer unseen here) or a newer write's trim took the
// cell off it. Otherwise it stays held, and the host would show the dead
// page's value over the newer write, so a user's same-value edit of it records
// nothing and is lost.
describe("orphaned adopted locks (soak 101914)", () => {
  const adopt = async () => {
    const p = promoted();
    // Offline: the drain adopts the dead host's row and plants its lock.
    p.store.getState()._drainOutbox();
    await sleep(20);
    expect(p.store.getState().pending[KEY]).toMatchObject({ value: "c", lock: "dead.3" });
    return p;
  };
  it("a row another page delivered (gone from disk) releases its lock on the next push", async () => {
    const { store, outbox } = await adopt();
    outbox.delete("dead-1");
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("a");
  });
  it("a row a newer write's trim took the cell off releases its lock on the next push", async () => {
    const { store, outbox } = await adopt();
    const row = outbox.get("dead-1")!;
    outbox.set("dead-1", { ...row, patches: undefined, locks: [] });
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("a");
  });
  it("a row still carrying the cell keeps its lock and its value", async () => {
    const { store } = await adopt();
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    await sleep(20);
    expect(store.getState().pending[KEY]).toMatchObject({ value: "c", lock: "dead.3" });
    expect(store.getState().items[A].title).toBe("c");
  });
  it("a lock hydrated from the shared cache that no row on disk names is released on the first push, before any drain", async () => {
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      items: {},
      pending: {},
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    // A new page: a dead page's lock came with the cache, its row long delivered.
    store.setState({ items: { [A]: { _id: A, title: "c", updated_at: 1 } }, pending: { [KEY]: { type: "field", value: "c", ts: 1, lock: "dead.9", base: "a" } } } as any);
    const outbox = new Map<string, OutboxEntry>();
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    await sleep(20);
    expect(store.getState().pending[KEY]).toBeUndefined();
    expect(store.getState().items[A].title).toBe("a");
  });
  it("an answered row keeps its lock until its echo", async () => {
    const { store, outbox } = await adopt();
    outbox.set("dead-1", { ...outbox.get("dead-1")!, acked: true } as any);
    store.getState().syncItems([{ _id: A, title: "a", updated_at: 2 }]);
    await sleep(20);
    expect(store.getState().pending[KEY]).toMatchObject({ value: "c", lock: "dead.3" });
  });
});
