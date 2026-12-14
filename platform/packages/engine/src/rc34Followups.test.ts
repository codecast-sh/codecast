// RC34 follow-ups: a row whose put failed goes to disk again once a later put succeeds (reputFailedRows), and a row
// that names in its args a row an older unsent create makes waits behind that create (argIdsOf, createsNamedRow).
import { describe, expect, it } from "bun:test";
import * as mw from "./middleware";
import { action, mutativeMiddleware } from "./middleware";
import type { OutboxEntry, PlatformConfig } from "./types";

const R = "r".repeat(32);
const X = "x".repeat(32);
const W = "w".repeat(32);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Read through the module so the file still loads on a build without the counters.
const stats = () => ((mw as any).engineStats ?? { argCreateHolds: 0, failedReputs: 0 }) as { argCreateHolds: number; failedReputs: number };

const CONFIG: PlatformConfig = {
  dbName: "rc34-followups",
  dbVersion: 1,
  registry: {
    items: { localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    tasks: { localFirst: true, dispatchTable: { table: "task_rows", kind: "collection" } },
    docs: { localFirst: true, dispatchTable: { table: "doc_rows", kind: "collection" } },
    pending: {},
  },
  syncRegistry: {},
};
// A task and a doc that share an id ("k"), in two collections.
const K = "k".repeat(32);

type Enqueue = (e: OutboxEntry, opts?: { keepStamp?: boolean }) => Promise<unknown>;

type Update = (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => Promise<unknown>;
// An atomic rewrite of one row, as the cache's.
const mapUpdate = (outbox: Map<string, OutboxEntry>): Update => async (id, edit) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, structuredClone(next)); };

// One page over a shared outbox. `enqueue` replaces the cache's put when given; `io` adds a rewrite (update) and
// replaces the removal.
function page(outbox: Map<string, OutboxEntry>, enqueue?: Enqueue, io: { update?: Update; remove?: (id: string) => Promise<unknown> } = {}) {
  let state: any;
  const w = mutativeMiddleware(
    () => ({
      items: { [R]: { _id: R, title: "t0", n: 0 }, [W]: { _id: W, title: "w0" } } as Record<string, any>,
      tasks: {} as Record<string, any>,
      docs: { [K]: { _id: K, title: "d0" } } as Record<string, any>,
      pending: {},
      rename: action(function (this: any, t: string) { this.items[R].title = t; }),
      setN: action(function (this: any, v: number) { this.items[R].n = v; }),
      createMany: action(function (this: any, ids: string[]) { for (const id of ids) this.items[id] = { _id: id, title: "new" }; }),
      deleteMany: action(function (this: any, ids: string[]) { for (const id of ids) delete this.items[id]; }),
      renameNamed: action(function (this: any, id: string, t: string) { if (this.items[id]) this.items[id].title = t; }),
      retitleW: action(function (this: any, t: string) { this.items[W].title = t; }),
    }),
    CONFIG,
    { retryDelays: [], lockManager: null, stampClock: null },
  )((x: any) => { state = x; }, () => state, { setState: () => {} });
  state = w;
  w._setOutbox(
    enqueue ?? (async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); }),
    io.remove ?? (async (id: string) => { outbox.delete(id); }),
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    ...(io.update ? [io.update] : []),
  );
  return { w, get s() { return state; } };
}

describe("RC34: a row whose put failed is put again after a later put succeeds (reputFailedRows)", () => {
  it("A's failed put is re-put under its own stamp once B's put succeeds, and a reload sends A before B", async () => {
    const outbox = new Map<string, OutboxEntry>();
    let fails = 1;
    const p1 = page(outbox, async (e) => {
      if (fails > 0) { fails--; throw new DOMException("A request was aborted", "AbortError"); }
      outbox.set(e.id, structuredClone(e));
    });
    const reputs0 = stats().failedReputs;
    // Offline: neither write is sent; A's put fails, B's succeeds.
    p1.s.rename("a");
    await sleep(5);
    p1.s.setN(1);
    // Well before the first timed retry (ENQUEUE_RETRY_MS[0] = 250 ms): only the re-put can have put A.
    await sleep(40);
    const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts);
    expect(rows.map((e) => e.action)).toEqual(["rename", "setN"]);
    expect(rows[0]!.ts).toBeLessThan(rows[1]!.ts);
    expect(stats().failedReputs - reputs0).toBe(1);
    // The page dies with both rows unsent; a reload drains them in the order they were made.
    p1.w._clearRuntimeBindings();
    const p2 = page(outbox);
    const sent: string[] = [];
    p2.w._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(40);
    expect(sent).toEqual(["rename", "setN"]);
    expect(outbox.size).toBe(0);
  });

  it("while every put fails, no re-put runs: each row gets its first put and its timed retries only", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const calls = new Map<string, number>();
    const p = page(outbox, async (e) => {
      calls.set(e.id, (calls.get(e.id) ?? 0) + 1);
      throw new DOMException("quota", "QuotaExceededError");
    });
    const reputs0 = stats().failedReputs;
    p.s.rename("a");
    p.s.setN(1);
    await sleep(100);
    // A third write while the first two wait on their retries: one put of its own, nothing for them.
    p.s.rename("b");
    await sleep(40);
    expect([...calls.values()]).toEqual([1, 1, 1]);
    // Past each row's first timed retry (250 ms after its failed put), short of the second (1000 ms after that).
    await sleep(300);
    expect([...calls.values()]).toEqual([2, 2, 2]);
    expect(stats().failedReputs - reputs0).toBe(0);
    expect(outbox.size).toBe(0);
  });
});

// The re-put also runs after a successful rewrite or removal of a row (afterStorageOk), not only after a new row's
// put: the only storage write after a failed put may be an older row's sentAt mark or its removal on ack.
// Each test: row O is put, then row A's put fails, so no later put can carry A to disk.
describe("RC34: a failed put is re-put after a later rewrite or removal succeeds (afterStorageOk)", () => {
  // O is on disk, A only in memory (its put failed), both offline. Returns A's stamp as its failed put carried it.
  async function oThenFailedA(outbox: Map<string, OutboxEntry>, io: { update?: Update; remove?: (id: string) => Promise<unknown> }, failAfterO: () => boolean) {
    let aStamp: number | undefined;
    const puts = new Map<string, number>();
    const p = page(outbox, async (e) => {
      puts.set(e.action, (puts.get(e.action) ?? 0) + 1);
      if (e.action === "setN" && failAfterO()) { aStamp ??= e.ts; throw new DOMException("A request was aborted", "AbortError"); }
      outbox.set(e.id, structuredClone(e));
    }, io);
    p.s.rename("o");
    await sleep(10);
    expect([...outbox.values()].map((e) => e.action)).toEqual(["rename"]);
    p.s.setN(1);
    await sleep(5);
    expect([...outbox.values()].map((e) => e.action)).toEqual(["rename"]);
    return { p, puts, aStamp: () => aStamp };
  }

  it("rewrite: O's sentAt mark is the only storage write after A's failed put, and A is re-put under its own stamp", async () => {
    const outbox = new Map<string, OutboxEntry>();
    let failing = true;
    const { p, aStamp } = await oThenFailedA(outbox, { update: mapUpdate(outbox), remove: async () => { throw new Error("no removal expected"); } }, () => failing);
    failing = false;
    const reputs0 = stats().failedReputs;
    // Online, every send hangs: each send marks its row sent on disk (a rewrite), and nothing is removed.
    p.w._setDispatch(() => new Promise(() => {}));
    // Well before A's first timed retry (250 ms after its failed put).
    await sleep(40);
    const rows = [...outbox.values()].sort((a, b) => a.ts - b.ts);
    expect(rows.map((e) => e.action)).toEqual(["rename", "setN"]);
    expect(rows[1]!.ts).toBe(aStamp()!);
    expect(rows[0]!.ts).toBeLessThan(rows[1]!.ts);
    expect(stats().failedReputs - reputs0).toBe(1);
    // The page dies with both sends unanswered; a reload sends them in the order they were made.
    p.w._clearRuntimeBindings();
    const p2 = page(outbox);
    const sent: string[] = [];
    p2.w._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(40);
    expect(sent).toEqual(["rename", "setN"]);
    expect(outbox.size).toBe(0);
  });

  it("removal: O's removal on its ack is the only storage write that succeeds after A's failed put, and A is re-put under its own stamp", async () => {
    const outbox = new Map<string, OutboxEntry>();
    let failing = true;
    // Every rewrite fails, so the removal is the only storage write that succeeds.
    const { p, aStamp } = await oThenFailedA(outbox, { update: async () => { throw new DOMException("A request was aborted", "AbortError"); } }, () => failing);
    failing = false;
    const reputs0 = stats().failedReputs;
    // Online: O's send is answered and its row removed; A's send hangs.
    p.w._setDispatch((a: string) => (a === "rename" ? Promise.resolve({}) : new Promise(() => {})));
    await sleep(40);
    expect([...outbox.values()].map((e) => [e.action, e.ts])).toEqual([["setN", aStamp()!]]);
    expect(stats().failedReputs - reputs0).toBe(1);
    p.w._clearRuntimeBindings();
    const p2 = page(outbox);
    const sent: string[] = [];
    p2.w._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(40);
    expect(sent).toEqual(["setN"]);
    expect(outbox.size).toBe(0);
  });

  it("while rewrites and puts keep failing, nothing loops: A gets its first put and its timed retries only", async () => {
    const outbox = new Map<string, OutboxEntry>();
    let updates = 0;
    const { p, puts } = await oThenFailedA(outbox, { update: async () => { updates++; throw new DOMException("A request was aborted", "AbortError"); } }, () => true);
    const reputs0 = stats().failedReputs;
    // Online, every send hangs: each send tries a rewrite (its sentAt mark), and every one fails.
    p.w._setDispatch(() => new Promise(() => {}));
    await sleep(40);
    expect(updates).toBeGreaterThan(0);
    expect(puts.get("setN")).toBe(1);
    // Past A's first timed retry, short of its second.
    await sleep(300);
    expect(puts.get("setN")).toBe(2);
    expect(puts.get("rename")).toBe(1);
    expect(stats().failedReputs - reputs0).toBe(0);
  });
});

// Rows another page left on disk: an older unsent createMany of X, an unrelated row Z, and a newer row whose args
// name X but which records no cell of X (its page never held X). The newer row is urgent (its `after` names Z).
// `locks` gives the newer row locks of its own (the stores they write decide which creates it waits on).
function deadRows(later: { action: string; args: unknown[]; locks?: unknown[]; patches?: unknown }) {
  const t = Date.now() - 1000;
  const create: OutboxEntry = {
    id: "dead-create", action: "createMany", args: [[X]], ts: t, owner: "dead-a",
    patches: { item_rows: { [X]: { _id: X, title: "new" } } },
    locks: [{ key: `items:${X}`, storeKey: "items", recordId: X, field: "", membership: "include", rowKey: "_id", lock: "a.1", ts: t, value: undefined, prior: undefined, hadPrior: false }],
  } as any;
  const z: OutboxEntry = {
    id: "dead-z", action: "retitleW", args: ["w1"], ts: t + 1, owner: "dead-b",
    patches: { item_rows: { [W]: { title: "w1" } } },
    locks: [{ key: `items:${W}:title`, storeKey: "items", recordId: W, field: "title", lock: "b.1", ts: t + 1, value: "w1", prior: "w0", hadPrior: true }],
  } as any;
  const named: OutboxEntry = { id: "dead-named", action: later.action, args: later.args, ts: t + 2, owner: "dead-b", after: ["dead-z"], ...(later.locks ? { locks: later.locks } : {}), ...(later.patches ? { patches: later.patches } : {}) } as any;
  return new Map<string, OutboxEntry>([[create.id, create], [z.id, z], [named.id, named]]);
}

async function adopt(outbox: Map<string, OutboxEntry>) {
  const p = page(outbox);
  const sent: string[] = [];
  p.w._setDispatch(async (a: string) => { sent.push(a); return {}; });
  await sleep(60);
  return sent;
}

describe("RC34: a row its args name waits behind the older unsent create of that row (argIdsOf, createsNamedRow)", () => {
  const titleLockOfR = (t: number) => [{ key: `items:${R}:title`, storeKey: "items", recordId: R, field: "title", lock: "b.2", ts: t, value: "t1", prior: "t0", hadPrior: true }];
  for (const later of [
    // No locks: any collection's create of a row the args name holds it (the rule before storesOf).
    { kind: "delete with no locks", action: "deleteMany", args: [[X]] },
    { kind: "edit with no locks", action: "renameNamed", args: [X, "t1"] },
    // Locks in the items store, the create's collection: still held (its lock is on another row, R).
    { kind: "delete with an items lock", action: "deleteMany", args: [[X]], locks: titleLockOfR(Date.now()), patches: { item_rows: { [R]: { title: "t1" } } } },
    { kind: "edit with an items lock", action: "renameNamed", args: [X, "t1"], locks: titleLockOfR(Date.now()), patches: { item_rows: { [R]: { title: "t1" } } } },
  ]) {
    it(`an urgent ${later.kind}, naming X only in its args, goes after the createMany of X (soak 100405)`, async () => {
      const outbox = deadRows(later);
      const holds0 = stats().argCreateHolds;
      const sent = await adopt(outbox);
      expect(sent.indexOf("createMany")).toBeGreaterThanOrEqual(0);
      expect(sent.indexOf("createMany")).toBeLessThan(sent.indexOf(later.action));
      expect(sent.sort()).toEqual(["createMany", later.action, "retitleW"].sort());
      expect(outbox.size).toBe(0);
      expect(stats().argCreateHolds - holds0).toBeGreaterThan(0);
    });
  }

  // storesOf: a create counts only in a collection the waiting row's own locks write. Task "k" and doc "k" share an id.
  it("an urgent doc edit naming doc k is not held behind an older unsent create of task k, and a newer edit of the doc goes after it", async () => {
    const t = Date.now() - 1000;
    const docLock = (lock: string, ts: number, value: string, prior: string) => ({ key: `docs:${K}:title`, storeKey: "docs", recordId: K, field: "title", lock, ts, value, prior, hadPrior: true });
    const rows: OutboxEntry[] = [
      { id: "dead-task", action: "createTask", args: [K, { title: "task" }], ts: t, owner: "dead-a",
        patches: { task_rows: { [K]: { _id: K, title: "task" } } },
        locks: [{ key: `tasks:${K}`, storeKey: "tasks", recordId: K, field: "", membership: "include", rowKey: "_id", lock: "a.1", ts: t, value: undefined, prior: undefined, hadPrior: false }] },
      { id: "dead-z", action: "retitleW", args: ["w1"], ts: t + 1, owner: "dead-b",
        patches: { item_rows: { [W]: { title: "w1" } } },
        locks: [{ key: `items:${W}:title`, storeKey: "items", recordId: W, field: "title", lock: "b.1", ts: t + 1, value: "w1", prior: "w0", hadPrior: true }] },
      { id: "dead-doc-1", action: "docEditMany", args: [[[K, "d1"]]], ts: t + 2, owner: "dead-b", after: ["dead-z"],
        patches: { doc_rows: { [K]: { title: "d1" } } }, locks: [docLock("b.2", t + 2, "d1", "d0")] },
      { id: "dead-doc-2", action: "docEditMany", args: [[[K, "d2"]]], ts: t + 3, owner: "dead-b",
        patches: { doc_rows: { [K]: { title: "d2" } } }, locks: [docLock("b.3", t + 3, "d2", "d1")] },
    ] as any;
    const outbox = new Map(rows.map((e) => [e.id, e] as const));
    const holds0 = stats().argCreateHolds;
    const p = page(outbox);
    const sent: string[] = [];
    p.w._setDispatch(async (a: string, args: any[]) => { sent.push(a === "docEditMany" ? `${a}:${args[0][0][1]}` : a); return {}; });
    await sleep(60);
    if (process.env.DBG) console.log("SENT", JSON.stringify(sent));
    expect([...sent].sort()).toEqual(["createTask", "docEditMany:d1", "docEditMany:d2", "retitleW"].sort());
    // Not held: the urgent doc edit goes ahead of the task create, and the newer doc edit after it.
    expect(sent.indexOf("docEditMany:d1")).toBeLessThan(sent.indexOf("createTask"));
    expect(sent.indexOf("docEditMany:d1")).toBeLessThan(sent.indexOf("docEditMany:d2"));
    expect(outbox.size).toBe(0);
    expect(stats().argCreateHolds - holds0).toBe(0);
  });

  it("a row naming no row an unsent create makes is not held, and counts no hold", async () => {
    const outbox = deadRows({ action: "deleteMany", args: [["n".repeat(32)]] });
    const holds0 = stats().argCreateHolds;
    const sent = await adopt(outbox);
    expect(sent.length).toBe(3);
    expect(stats().argCreateHolds - holds0).toBe(0);
  });
});
