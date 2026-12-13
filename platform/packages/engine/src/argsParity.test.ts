// A row whose write rides only in its mutation's args has no cells for a trim
// to take out. When a reconnect drain re-sends one, a later row of the same
// page that the drain read unanswered and that was acknowledged since landed
// first, and the re-send put the older args back over it (soak 100088). The
// drain sends that later row again after the re-send, tagged "args-parity".
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, sync, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const A = "a".repeat(32);
const B = "b".repeat(32);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const config = (patchBacked: boolean): PlatformConfig => ({
  dbName: "args-parity",
  dbVersion: 1,
  landLocksOnAck: false,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, ...(patchBacked ? { dispatchTable: { table: "item_rows", kind: "collection" } } : {}) },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
}) as unknown as PlatformConfig;

type Mode = "hang" | "fail" | "applied" | "applied-answered-late" | "second-refused-late";
type Send = { title: string; id: string; reason?: string };

// Edits `first` then `second` (each [row id, title]) are sent while online and
// left unanswered; the window goes offline and back (a new dispatch binding)
// and the drain re-sends what is unanswered. The server applies a send's args
// (args-only) or its row patches (patch-backed), as codecast's updateTask and
// applyPatches do. `between`: another client's write of row A between the two.
async function run(mode: Mode, opts: { patchBacked?: boolean; second?: [string, string]; between?: string } = {}) {
  const patchBacked = !!opts.patchBacked;
  const platform = createLocalFirstStore<any>(config(patchBacked), () => ({
    items: {},
    pending: {},
    retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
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
  const server: Record<string, string> = { [A]: "c", [B]: "c" };
  const apply = (args: any[], grouped: any) => {
    if (patchBacked) { for (const [id, p] of Object.entries<any>(grouped?.item_rows ?? {})) if (p.title !== undefined) server[id] = p.title; }
    else server[args[0]] = args[1];
  };
  const sends: Send[] = [];
  const late: Array<() => void> = [];
  store.getState()._setDispatch(async (_a: string, args: any[], grouped: any, _r: any, _c: any, meta?: any) => {
    sends.push({ id: args[0], title: args[1], ...(meta?.reason ? { reason: meta.reason } : {}) });
    if (mode === "fail") throw new Error("network down");
    if (mode === "applied" || mode === "applied-answered-late") apply(args, grouped);
    if (mode === "applied-answered-late") return new Promise((r) => late.push(() => r(null)));
    // The first edit lands and is answered late; the second is refused, also late (the server never applies it).
    if (mode === "second-refused-late") {
      if (sends.length === 1) { apply(args, grouped); return new Promise((r) => late.push(() => r(null))); }
      return new Promise((_r, reject) => late.push(() => reject(new Error("Uncaught Error: refused"))));
    }
    return new Promise(() => {});
  });
  store.getState().retitle(A, "n1");
  await sleep(5);
  if (opts.between !== undefined) server[A] = opts.between;
  const [id2, t2] = opts.second ?? [A, "n2"];
  store.getState().retitle(id2, t2);
  await sleep(20);
  const before = sends.length;
  store.getState()._setDispatch(async (_a: string, args: any[], grouped: any, _r: any, _c: any, meta?: any) => {
    sends.push({ id: args[0], title: args[1], ...(meta?.reason ? { reason: meta.reason } : {}) });
    apply(args, grouped);
    return null;
  });
  store.getState()._drainOutbox();
  // The original sends' answers arrive once the drain is under way.
  await Promise.resolve();
  for (const r of late) r();
  await sleep(80);
  return { server, resends: sends.slice(before), shown: store.getState().items };
}

describe("args-parity re-send (soak 100088)", () => {
  it("a later edit acknowledged while the drain re-sends an older args-only edit goes out again after it, tagged", async () => {
    const { server, resends, shown } = await run("applied-answered-late");
    expect(server[A]).toBe("n2");
    expect(shown[A].title).toBe("n2");
    expect(resends).toEqual([{ id: A, title: "n1" }, { id: A, title: "n2", reason: "args-parity" }]);
  });

  for (const mode of ["hang", "fail", "applied"] as const) {
    it(`unanswered sends (${mode}) are re-sent in order with no parity copy`, async () => {
      const { server, resends } = await run(mode);
      expect(server[A]).toBe("n2");
      expect(resends.map((s) => s.title)).toEqual(["n1", "n2"]);
      expect(resends.some((s) => s.reason)).toBe(false);
    });
  }

  it("another client's write of the cell between the two sends costs one parity copy, and the page's last edit wins", async () => {
    const { server, resends } = await run("applied-answered-late", { between: "o" });
    expect(server[A]).toBe("n2");
    expect(resends.filter((s) => s.reason === "args-parity")).toEqual([{ id: A, title: "n2", reason: "args-parity" }]);
  });

  // RC39 soak 101471: a refused write was copied in the same op it was refused, the copy was answered ok, and the
  // server held the refused value (164 ops in the plan without the user's later delete). A refusal is the server's
  // answer: the parity copy is only for a row the server acknowledged.
  it("a later edit refused while the drain re-sends an older edit gets no parity copy, and the server keeps the older value", async () => {
    const { server, resends, shown } = await run("second-refused-late");
    expect(resends).toEqual([{ id: A, title: "n1" }]);
    expect(server[A]).toBe("n1");
    expect(shown[A].title).not.toBe("n2");
  });

  it("a later edit of another row is not sent again", async () => {
    const { server, resends } = await run("applied-answered-late", { second: [B, "n2"] });
    expect(server[A]).toBe("n1");
    expect(server[B]).toBe("n2");
    expect(resends.some((s) => s.reason)).toBe(false);
  });

  it("a patch-backed later edit is still skipped once acknowledged: the trim keeps the re-send off its cell", async () => {
    const { server, resends } = await run("applied-answered-late", { patchBacked: true });
    expect(server[A]).toBe("n2");
    expect(resends.some((s) => s.reason)).toBe(false);
  });
});

// The stash/restore shape (codecast's stashSession / restoreSession): a
// patch-backed row whose server write also runs a side effect from the call
// (the per-viewer hide). A stash writes two cells and a later restore clears
// one, so a re-sent stash keeps the other cell, goes out, and hides the row
// again over the restore unless the restore follows it.
async function stashRestore(restoreClears: string[]) {
  const platform = createLocalFirstStore<any>(config(true), () => ({
    items: {},
    pending: {},
    stash: action(function (this: any, id: string) { this.items[id].stashed_at = 5; this.items[id].stash_hidden = true; }),
    restore: action(function (this: any, id: string) { for (const f of restoreClears) this.items[id][f] = null; }),
    syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }), { retryDelays: [], lockManager: null, stampClock: null });
  const store = platform.useStore;
  store.setState({ items: { [A]: { _id: A, title: "c", stashed_at: null, stash_hidden: null, updated_at: 1 } }, pending: {} } as any);
  const outbox = new Map<string, OutboxEntry>();
  store.getState()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
  );
  const server = { hidden: false };
  const sends: Array<{ action: string; reason?: string; patch: any }> = [];
  // The server's side effect, from the action alone, as hideForViewerByClientId / unhideConversationForViewer.
  const sideEffect = (action: string) => { if (action === "stash") server.hidden = true; if (action === "restore") server.hidden = false; };
  const late: Array<() => void> = [];
  store.getState()._setDispatch(async (action: string, _args: any, grouped: any, _r: any, _c: any, meta?: any) => {
    sends.push({ action, patch: grouped?.item_rows?.[A] ?? null, ...(meta?.reason ? { reason: meta.reason } : {}) });
    sideEffect(action);
    return new Promise((r) => late.push(() => r(null)));
  });
  store.getState().stash(A);
  await sleep(5);
  store.getState().restore(A);
  await sleep(20);
  const before = sends.length;
  store.getState()._setDispatch(async (action: string, _args: any, grouped: any, _r: any, _c: any, meta?: any) => {
    sends.push({ action, patch: grouped?.item_rows?.[A] ?? null, ...(meta?.reason ? { reason: meta.reason } : {}) });
    sideEffect(action);
    return null;
  });
  store.getState()._drainOutbox();
  await Promise.resolve();
  for (const r of late) r();
  await sleep(80);
  return { server, resends: sends.slice(before) };
}

describe("args-parity re-send after a partly trimmed re-send (stash/restore)", () => {
  it("a restore acknowledged while the drain re-sends a partly trimmed older stash goes out again after it", async () => {
    const { server, resends } = await stashRestore(["stashed_at"]);
    expect(resends.map((s) => s.action)).toEqual(["stash", "restore"]);
    expect(resends[0].patch).toEqual({ stash_hidden: true });
    expect(resends[1].reason).toBe("args-parity");
    expect(server.hidden).toBe(false);
  });

  it("an older stash the restore wholly covers is trimmed to nothing, not sent, and costs no parity copy", async () => {
    const { server, resends } = await stashRestore(["stashed_at", "stash_hidden"]);
    expect(resends.some((s) => s.action === "stash")).toBe(false);
    expect(resends.some((s) => s.reason)).toBe(false);
    expect(server.hidden).toBe(false);
  });
});

// The re-sent row created the record (its lock is the record's include lock)
// and the later row edits a field of it: they overlap (soak 100088 on the
// harness's notes and an args-only collection, whose create writes its args).
async function createThenEdit(patchBacked: boolean, deduped = false) {
  const N = "n".repeat(32);
  const cfg: any = config(patchBacked);
  if (deduped) cfg.dedupedCreateActions = new Set(["make"]);
  const platform = createLocalFirstStore<any>(cfg, () => ({
    items: {},
    pending: {},
    make: action(function (this: any, id: string, title: string) { this.items[id] = { _id: id, title }; }),
    retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }), { retryDelays: [], lockManager: null, stampClock: null });
  const store = platform.useStore;
  store.setState({ items: {}, pending: {} } as any);
  const outbox = new Map<string, OutboxEntry>();
  store.getState()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
  );
  const server: Record<string, string> = {};
  // As the harness's notes and docs: the server takes the title from the args, a create's included.
  const apply = (action: string, args: any[]) => { if (deduped && action === "make") server[args[0]] ??= args[1]; else server[args[0]] = args[1]; };
  const sends: Send[] = [];
  const late: Array<() => void> = [];
  store.getState()._setDispatch(async (a: string, args: any[], _g: any, _r: any, _c: any, meta?: any) => {
    sends.push({ id: args[0], title: args[1], ...(meta?.reason ? { reason: meta.reason } : {}) });
    apply(a, args);
    return new Promise((r) => late.push(() => r(null)));
  });
  store.getState().make(N, "n1");
  await sleep(5);
  store.getState().retitle(N, "n2");
  await sleep(20);
  const before = sends.length;
  store.getState()._setDispatch(async (a: string, args: any[], _g: any, _r: any, _c: any, meta?: any) => {
    sends.push({ id: args[0], title: args[1], ...(meta?.reason ? { reason: meta.reason } : {}) });
    apply(a, args);
    return null;
  });
  store.getState()._drainOutbox();
  await Promise.resolve();
  for (const r of late) r();
  await sleep(80);
  return { title: server[N], resends: sends.slice(before) };
}

describe("args-parity re-send after a re-sent create (soak 100088)", () => {
  it("a re-sent create the server deduplicates is followed by no parity copy, and the later edit stands (sweep 101975)", async () => {
    const { title, resends } = await createThenEdit(false, true);
    expect(title).toBe("n2");
    expect(resends.some((s) => s.reason)).toBe(false);
  });
  for (const patchBacked of [false, true]) {
    it(`a later edit of the record a re-sent create made goes out again after it (${patchBacked ? "patch-backed" : "args-only"})`, async () => {
      const { title, resends } = await createThenEdit(patchBacked);
      expect(title).toBe("n2");
      expect(resends.at(-1)).toEqual({ id: "n".repeat(32), title: "n2", reason: "args-parity" });
    });
  }
});

// An older args-only row whose locks are gone (stripped here on disk, as after
// a landing or a trim) has no cells either: its args name the record it
// writes, and only a later row of that record goes out again after it. A later
// create of another record never does (soak 100009).
async function lockless(later: "edit" | "create", emptied = false, patchOnly = false) {
  const cfg: any = config(emptied);
  // As plain config may hand it: an array, which the engine must read without throwing in a drain.
  if (patchOnly) cfg.patchOnlyActions = ["retitle", "renumber"];
  const platform = createLocalFirstStore<any>(cfg, () => ({
    items: {},
    pending: {},
    make: action(function (this: any, id: string, title: string) { this.items[id] = { _id: id, title }; }),
    retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    renumber: action(function (this: any, id: string, n: number) { this.items[id].n = n; }),
    syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }), { retryDelays: [], lockManager: null, stampClock: null });
  const store = platform.useStore;
  store.setState({ items: { [A]: { _id: A, title: "c", n: 0, updated_at: 1 } }, pending: {} } as any);
  const outbox = new Map<string, OutboxEntry>();
  store.getState()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
  );
  const server: Record<string, string> = {};
  // Args-only: the server takes the args; patch-backed (emptied): only the row patches.
  const apply = (args: any[], grouped: any) => {
    if (!emptied) server[args[0]] = args[1];
    else for (const [id, p] of Object.entries<any>(grouped?.item_rows ?? {})) if (p.title !== undefined) server[id] = p.title;
  };
  const sends: Send[] = [];
  const late: Array<() => void> = [];
  store.getState()._setDispatch(async (_a: string, args: any[], grouped: any, _r: any, _c: any, meta?: any) => {
    sends.push({ id: args[0], title: args[1], ...(meta?.reason ? { reason: meta.reason } : {}) });
    apply(args, grouped);
    return new Promise((r) => late.push(() => r(null)));
  });
  store.getState().retitle(A, "n1");
  await sleep(5);
  // Emptied: the later row edits another field of the record (outbox 103281).
  if (later === "edit") { if (emptied) store.getState().renumber(A, 7); else store.getState().retitle(A, "n2"); }
  else store.getState().make(B, "b1");
  await sleep(20);
  const first = [...outbox.values()].sort((a, b) => a.ts - b.ts)[0];
  // Locks gone; an emptied row (another window's trim) has no patch either.
  outbox.set(first.id, { ...first, locks: [], ...(emptied ? { patches: undefined } : {}) });
  const before = sends.length;
  store.getState()._setDispatch(async (_a: string, args: any[], grouped: any, _r: any, _c: any, meta?: any) => {
    sends.push({ id: args[0], title: args[1], ...(meta?.reason ? { reason: meta.reason } : {}) });
    apply(args, grouped);
    return null;
  });
  store.getState()._drainOutbox();
  await Promise.resolve();
  for (const r of late) r();
  await sleep(80);
  return { server, resends: sends.slice(before), left: outbox.size };
}

describe("args-parity re-send after a lockless re-send", () => {
  it("a later edit of the record the lockless re-send's args name goes out again after it", async () => {
    const { server, resends } = await lockless("edit");
    expect(server[A]).toBe("n2");
    expect(resends.at(-1)?.reason).toBe("args-parity");
  });
  it("a later create of another record gets no parity copy (soak 100009)", async () => {
    const { resends } = await lockless("create");
    expect(resends.some((s) => s.reason)).toBe(false);
  });
  it("a row another window's trim emptied, of a patch-only action, writes nothing on re-send and costs no parity copy (RC20 soak, outbox 103281)", async () => {
    const { resends, left } = await lockless("edit", true, true);
    expect(resends.some((s) => s.reason)).toBe(false);
    // The drain ran to the end: the re-sent row went out and the outbox emptied.
    expect(resends.some((s) => s.title === "n1")).toBe(true);
    expect(left).toBe(0);
  });
  it("a row another window's trim emptied, of an action with a server side effect, is followed by the later row of its record", async () => {
    const { resends } = await lockless("edit", true, false);
    expect(resends.at(-1)?.reason).toBe("args-parity");
  });
});

// A parity copy never lands against a newer write of this page (soak mid-nt
// 576): an older edit of a row is re-sent, a later delete of it was answered
// late, and a still later restore of the row was answered before the
// reconnect. The delete's copy would remove the row the restore brought back.
describe("args-parity copy against a newer write", () => {
  it("a delete's copy is trimmed of the row a later restore wrote, and does not go out", async () => {
    const platform = createLocalFirstStore<any>(config(true), () => ({
      items: {},
      pending: {},
      retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
      remove: action(function (this: any, id: string) { delete this.items[id]; }),
      restore: action(function (this: any, id: string) { this.items[id] = { _id: id, title: "r", updated_at: 1 }; }),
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
    const server: { exists: boolean; title: string } = { exists: true, title: "c" };
    const apply = (grouped: any) => {
      const p = grouped?.item_rows?.[A];
      if (p === null) server.exists = false;
      else if (p) { if (p._id !== undefined || !server.exists) server.exists = true; if (p.title !== undefined) server.title = p.title; }
    };
    const sends: Array<{ action: string; reason?: string }> = [];
    const answers = new Map<string, () => void>();
    store.getState()._setDispatch(async (a: string, _args: any, grouped: any, _r: any, _c: any, meta?: any) => {
      sends.push({ action: a, ...(meta?.reason ? { reason: meta.reason } : {}) });
      apply(grouped);
      return new Promise((r) => answers.set(a, () => r(null)));
    });
    store.getState().retitle(A, "n1");
    await sleep(5);
    store.getState().remove(A);
    await sleep(5);
    store.getState().restore(A);
    await sleep(20);
    // The restore is answered before the reconnect; the edit and the delete are not.
    answers.get("restore")?.();
    await sleep(20);
    const before = sends.length;
    store.getState()._setDispatch(async (a: string, _args: any, grouped: any, _r: any, _c: any, meta?: any) => {
      sends.push({ action: a, ...(meta?.reason ? { reason: meta.reason } : {}) });
      apply(grouped);
      return null;
    });
    store.getState()._drainOutbox();
    await Promise.resolve();
    answers.get("retitle")?.();
    answers.get("remove")?.();
    await sleep(80);
    const resends = sends.slice(before);
    expect(resends.some((s) => s.action === "remove" && s.reason === "args-parity")).toBe(false);
    expect(server.exists).toBe(true);
  });
});

// Outbox 101914: the copy's rows are the rows it still writes after its own
// trim. A later row acknowledged mid-drain overlapped the stale re-send only
// by a row a newer write now owns, so its copy went out trimmed to rows the
// re-send never wrote, followed nothing, and re-sent an acknowledged value.
describe("args-parity copy trimmed off the re-sent row (outbox 101914)", () => {
  it("a later row whose trimmed patch shares no row with the trimmed re-send gets no copy", async () => {
    const C = "c".repeat(32);
    const platform = createLocalFirstStore<any>(config(true), () => ({
      items: {},
      pending: {},
      edit: action(function (this: any, id: string, done: boolean, title: string) { this.items[id].done = done; this.items[id].title = title; }),
      editMany: action(function (this: any, ids: string[], title: string) { for (const id of ids) this.items[id].title = title; }),
      retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [B]: { _id: B, title: "s", done: false, updated_at: 1 }, [C]: { _id: C, title: "s", done: false, updated_at: 1 } }, pending: {} } as any);
    const outbox = new Map<string, OutboxEntry>();
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    const server: Record<string, any> = { [B]: { title: "s", done: false }, [C]: { title: "s", done: false } };
    const apply = (grouped: any) => { for (const [id, p] of Object.entries<any>(grouped?.item_rows ?? {})) server[id] = { ...server[id], ...p }; };
    const sends: Array<{ action: string; patch: any; reason?: string }> = [];
    const late: Array<() => void> = [];
    // Online: every send applies; only the editMany is answered, late. The rest hang.
    store.getState()._setDispatch(async (a: string, _args: any, grouped: any) => {
      apply(grouped);
      return a === "editMany" ? new Promise((r) => late.push(() => r(null))) : new Promise(() => {});
    });
    store.getState().edit(B, true, "x");          // the row the drain re-sends, trimmed to b.done
    await sleep(5);
    store.getState().editMany([C, B], "v27");      // acknowledged mid-drain
    await sleep(5);
    store.getState().retitle(B, "newer");          // a newer write owning b.title
    await sleep(20);
    store.getState()._setDispatch(async (a: string, _args: any, grouped: any, _r: any, _c: any, meta?: any) => {
      sends.push({ action: a, patch: grouped?.item_rows ?? null, ...(meta?.reason ? { reason: meta.reason } : {}) });
      apply(grouped);
      return null;
    });
    store.getState()._drainOutbox();
    await Promise.resolve();
    for (const r of late) r();
    await sleep(80);
    // Both sides trimmed of b.title: the re-send keeps b.done, the copy only c.
    expect(sends.find((s) => s.action === "edit")?.patch).toEqual({ [B]: { done: true } });
    expect(sends.some((s) => s.reason === "args-parity")).toBe(false);
    expect(server[B]).toEqual({ title: "newer", done: true });
    expect(server[C].title).toBe("v27");
  });
});

// Outbox 100034: a patch-only re-send writes only the cells its patch carries.
// A later row acknowledged mid-drain gets a copy only where it shares a cell
// with such a re-send, never because the two write the same row.
describe("args-parity copy after a patch-only re-send (outbox 100034)", () => {
  async function shape() {
    const cfg: any = { ...config(true), patchOnlyActions: ["retitle", "mark"] };
    const platform = createLocalFirstStore<any>(cfg, () => ({
      items: {},
      pending: {},
      retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
      mark: action(function (this: any, id: string, done: boolean) { this.items[id].done = done; }),
      syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [B]: { _id: B, title: "s", done: true, updated_at: 1 } }, pending: {} } as any);
    const outbox = new Map<string, OutboxEntry>();
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    const late: Array<() => void> = [];
    // The older row (re-sent by the drain), then the later one, answered late.
    store.getState()._setDispatch(async () => new Promise(() => {}));
    store.getState().retitle(B, "x");
    await sleep(5);
    store.getState()._setDispatch(async () => new Promise((r) => late.push(() => r(null))));
    store.getState().mark(B, false);
    await sleep(20);
    const sends: Array<{ action: string; patch: any; reason?: string }> = [];
    store.getState()._setDispatch(async (a: string, _args: any, grouped: any, _r: any, _c: any, meta?: any) => {
      sends.push({ action: a, patch: grouped?.item_rows?.[B] ?? null, ...(meta?.reason ? { reason: meta.reason } : {}) });
      return null;
    });
    store.getState()._drainOutbox();
    await Promise.resolve();
    for (const r of late) r();
    await sleep(80);
    return sends;
  }

  it("a later row of another cell of the same row gets no copy", async () => {
    const sends = await shape();
    expect(sends.some((s) => s.action === "retitle" && s.patch?.title === "x")).toBe(true);
    expect(sends.some((s) => s.reason === "args-parity")).toBe(false);
  });
});

// Seed 148: a re-send's args name a record only in a collection the re-send
// writes. A doc edit's args naming "x" are no write of task "x", so a later
// task row acknowledged mid-drain gets no copy behind it.
describe("args-parity copy across collections (seed 148)", () => {
  it("a later row of another collection with the same record id gets no copy", async () => {
    const X = "x".repeat(32);
    const cfg: any = {
      ...config(true),
      registry: { ...(config(true) as any).registry, docs: { persistence: { kind: "collection", key: "docs" }, localFirst: true } },
      syncRegistry: { items: { isDelta: true }, docs: { isDelta: true } },
    };
    const platform = createLocalFirstStore<any>(cfg, () => ({
      items: {},
      docs: {},
      pending: {},
      docEdit: action(function (this: any, id: string, text: string) { this.docs[id].text = text; }),
      retitle: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    }), { retryDelays: [], lockManager: null, stampClock: null });
    const store = platform.useStore;
    store.setState({ items: { [X]: { _id: X, title: "s", updated_at: 1 } }, docs: { [X]: { _id: X, text: "s", updated_at: 1 } }, pending: {} } as any);
    const outbox = new Map<string, OutboxEntry>();
    store.getState()._setOutbox(
      async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    );
    const late: Array<() => void> = [];
    // The doc edit hangs (the drain re-sends it); the task edit is answered late.
    store.getState()._setDispatch(async () => new Promise(() => {}));
    store.getState().docEdit(X, "d1");
    await sleep(5);
    store.getState()._setDispatch(async () => new Promise((r) => late.push(() => r(null))));
    store.getState().retitle(X, "t2");
    await sleep(20);
    const sends: Array<{ action: string; reason?: string }> = [];
    store.getState()._setDispatch(async (a: string, _args: any, _g: any, _r: any, _c: any, meta?: any) => {
      sends.push({ action: a, ...(meta?.reason ? { reason: meta.reason } : {}) });
      return null;
    });
    store.getState()._drainOutbox();
    await Promise.resolve();
    for (const r of late) r();
    await sleep(80);
    expect(sends.some((s) => s.action === "docEdit")).toBe(true);
    expect(sends.some((s) => s.reason === "args-parity")).toBe(false);
  });
});
