import { describe, expect, it } from "bun:test";
import {
  action,
  asyncAction,
  DispatchNotWiredError,
  groupPatchesByTable,
  isPermanentDispatchError,
  makeIsMustDeliverEntry,
  makeOutboxFailureDisposition,
  mutativeMiddleware,
  MAX_OUTBOX_BOOT_ATTEMPTS,
  OutboxGaveUpError,
  receiptAsyncAction,
  sync,
  defaultIsServerId,
} from "./middleware";
import { deriveRegistryMaps } from "./registry";
import { freezeTable } from "./freeze";
import type { OutboxEntry, PlatformConfig } from "./types";
import { OUTBOX_OWNER_LOCK_PREFIX, type LockManagerLike } from "./outboxOwner";

const SERVER_ID = "a".repeat(32);
const OTHER_ID = "b".repeat(32);

const CONFIG: PlatformConfig = {
  dbName: "test",
  dbVersion: 1,
  registry: {
    items: {
      persistence: { kind: "collection", key: "items" },
      localFirst: true,
      dispatchTable: { table: "item_rows", kind: "collection" },
      // An append-stream field: optimistic writes render instantly, the
      // server's full set reconciles them — never field-locked.
      unprotectedFields: ["comments"],
    },
    // A projection of another table: only a few fields are real server state.
    cards: {
      persistence: { kind: "collection", key: "cards" },
      localFirst: true,
      dispatchTable: { table: "item_rows", kind: "collection", fields: ["title"] },
    },
    prefs: {
      persistence: { kind: "meta", key: "prefs" },
      dispatchTable: { table: "client_prefs", kind: "singleton" },
    },
    activeId: {
      persistence: { kind: "meta", key: "activeId" },
      dispatchFieldTable: "client_prefs",
    },
    pending: { persistence: { kind: "meta", key: "pending" } },
    roster: { persistence: { kind: "meta", key: "roster" }, localFirst: true },
    me: { persistence: { kind: "meta", key: "me" }, localFirst: true },
    // Declared on the registry entry itself, as an app's client registry does.
    marks: { persistence: { kind: "meta", key: "marks" }, localFirst: true, sync: { kind: "list", rowKey: "message_id" } },
  },
  syncRegistry: { roster: { kind: "list" }, me: { kind: "singleton" } },
  mustDeliverActions: new Set(["sendNote"]),
  outboxCoalesceKeys: {
    setLayout: (args) => (typeof args[0] === "string" ? `setLayout:${args[0]}` : null),
  },
  hideAckFields: new Set(["hidden_at"]),
};

const MAPS = deriveRegistryMaps(CONFIG.registry);
const GROUP_CTX = {
  tableMap: MAPS.dispatchTableMap,
  fieldToTable: MAPS.dispatchFieldTableMap,
  isServerId: defaultIsServerId,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(2);
  }
}

function makeHarness(opts?: {
  config?: PlatformConfig;
  retryDelays?: number[];
  // Two windows on one origin share one outbox table.
  outbox?: Map<string, OutboxEntry>;
  lockManager?: LockManagerLike | null;
}) {
  const outbox = opts?.outbox ?? new Map<string, OutboxEntry>();
  const dispatched: Array<{
    action: string;
    args: any;
    patches: any;
    result: any;
    commandId?: string;
  }> = [];
  const enqueueGate: Array<() => void> = [];
  let holdEnqueue = false;
  let state: any;
  const set = (next: any) => { state = next; };
  const get = () => state;
  const api = { setState: (partial: any) => { state = { ...state, ...partial }; } };

  const wrapped = mutativeMiddleware(
    () => ({
      items: {} as Record<string, any>,
      cards: {} as Record<string, any>,
      prefs: {} as Record<string, any>,
      activeId: null as string | null,
      pending: {} as Record<string, any>,
      rolledBack: [] as string[],
      roster: [{ _id: "r1", vis: "full" }, { _id: "r2", vis: "full" }] as any[],
      me: { _id: "u", status: "online" } as any,
      setVis: action(function (this: any, id: string, vis: string) {
        this.roster.find((r: any) => r._id === id).vis = vis;
      }),
      marks: [{ _id: "s1", message_id: "m1" }] as any[],
      toggleMark: action(function (this: any, messageId: string) {
        const i = this.marks.findIndex((m: any) => m.message_id === messageId);
        if (i === -1) this.marks.unshift({ _id: `temp_${messageId}`, message_id: messageId });
        else this.marks.splice(i, 1);
      }),
      setStatus: action(function (this: any, status: string) {
        this.me.status = status;
      }),
      poke: action(function (this: any, id: string, title = "t") {
        this.items[id] = { _id: id, title };
      }),
      rename: action(function (this: any, id: string, title: string) {
        this.items[id].title = title;
      }),
      seedRow: action(function (this: any, id: string, row: any) {
        this.items[id] = { _id: id, ...row };
      }),
      appendTag: action(function (this: any, id: string, tag: any) {
        this.items[id].tags.push(tag);
      }),
      setComments: action(function (this: any, id: string, cs: any[]) {
        this.items[id].comments = cs;
      }),
      hide: action(function (this: any, id: string, at: number) {
        this.items[id].hidden_at = at;
        this.items[id].is_hidden = true;
      }),
      drop: action(function (this: any, id: string) {
        delete this.items[id];
      }),
      setLayout: action(function (this: any, key: string, value: string) {
        this.prefs[key] = value;
      }),
      sendNote: asyncAction(function (this: any, id: string) {
        this.items[id] = { _id: id, title: "note" };
      }),
      pokeAsync: asyncAction(function (this: any, id: string) {
        this.items[id] = { _id: id };
      }),
      createThing: receiptAsyncAction(function (this: any, id: string) {
        this.items[id] = { _id: id };
        return { stubId: id };
      }),
      localOnly: sync(function (this: any, id: string) {
        this.items[id] = { _id: id, local: true };
      }),
      // A copy of a collection made through the draft holds a child draft per row.
      freezeCopyThroughDraft: sync(function (this: any) {
        this.items = Object.freeze({ ...this.items });
      }),
      freezeTableCopyThroughDraft: sync(function (this: any) {
        this.items = freezeTable({ ...this.items });
      }),
      _handleReceiptRejection: sync(function (this: any, _action: string, localResult: any) {
        this.rolledBack.push(localResult?.stubId);
        delete this.items[localResult?.stubId];
        return ["items"];
      }),
    }),
    opts?.config ?? CONFIG,
    {
      retryDelays: opts?.retryDelays ?? [],
      storageWatchdogMs: 50_000,
      ...(opts && "lockManager" in opts ? { lockManager: opts.lockManager } : {}),
    },
  )(set, get, api);
  state = wrapped;

  wrapped._setOutbox(
    async (entry: OutboxEntry) => {
      if (holdEnqueue) await new Promise<void>((resolve) => enqueueGate.push(resolve));
      outbox.set(entry.id, entry);
    },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].sort((a, b) => a.ts - b.ts),
  );

  return {
    wrapped,
    outbox,
    dispatched,
    get state() { return state; },
    holdEnqueue: (v: boolean) => { holdEnqueue = v; },
    releaseEnqueues: () => { while (enqueueGate.length) enqueueGate.shift()!(); },
    wireDispatch(
      fn: (action: string, args: any, patches: any, result: any, commandId?: string) => Promise<any>,
    ) {
      wrapped._setDispatch(
        async (a: string, args: any, patches: any, result: any, commandId?: string) => {
          dispatched.push({ action: a, args, patches, result, commandId });
          return fn(a, args, patches, result, commandId);
        },
      );
    },
  };
}

describe("frozen values that hold a draft", () => {
  it("refuses the commit outside production, naming the action and the rows", () => {
    const h = makeHarness();
    h.state.localOnly("a");
    const before = h.state.items;
    expect(() => h.state.freezeCopyThroughDraft()).toThrow(/freezeCopyThroughDraft committed a revoked draft at items\.a/);
    // Nothing landed: the store still holds the readable rows.
    expect(h.state.items).toBe(before);
    expect(h.state.items.a.local).toBe(true);
  });

  it("commits readable rows when the copy goes through freezeTable", () => {
    const h = makeHarness();
    h.state.localOnly("a");
    h.state.freezeTableCopyThroughDraft();
    expect(h.state.items.a).toEqual({ _id: "a", local: true });
  });
});

describe("groupPatchesByTable", () => {
  it("maps a collection field write onto its server table", () => {
    const grouped = groupPatchesByTable(
      [{ op: "replace", path: ["items", SERVER_ID, "title"], value: "hi" } as any],
      {},
      GROUP_CTX,
    );
    expect(grouped).toEqual({ item_rows: { [SERVER_ID]: { title: "hi" } } });
  });

  it("rebuilds a nested path under its field", () => {
    const grouped = groupPatchesByTable(
      [{ op: "replace", path: ["items", SERVER_ID, "meta", "flags", "starred"], value: true } as any],
      {},
      GROUP_CTX,
    );
    expect(grouped.item_rows[SERVER_ID].meta).toEqual({ flags: { starred: true } });
  });

  it("turns a cleared field into an explicit null tombstone", () => {
    const grouped = groupPatchesByTable(
      [{ op: "remove", path: ["items", SERVER_ID, "title"] } as any],
      {},
      GROUP_CTX,
    );
    expect(grouped.item_rows[SERVER_ID].title).toBeNull();
  });

  it("skips stub ids the server cannot act on", () => {
    const grouped = groupPatchesByTable(
      [{ op: "replace", path: ["items", "stub-1", "title"], value: "hi" } as any],
      {},
      GROUP_CTX,
    );
    expect(grouped).toEqual({ item_rows: {} });
  });

  it("drops fields outside a projection's allowlist", () => {
    const grouped = groupPatchesByTable(
      [
        { op: "replace", path: ["cards", SERVER_ID, "title"], value: "keep" } as any,
        { op: "replace", path: ["cards", SERVER_ID, "derived_badge"], value: "drop" } as any,
      ],
      {},
      GROUP_CTX,
    );
    expect(grouped.item_rows[SERVER_ID]).toEqual({ title: "keep" });
  });

  it("writes a singleton table under its single key", () => {
    const grouped = groupPatchesByTable(
      [{ op: "replace", path: ["prefs", "theme"], value: "dark" } as any],
      {},
      GROUP_CTX,
    );
    expect(grouped).toEqual({ client_prefs: { _: { theme: "dark" } } });
  });

  it("sends the whole current value for a field-mapped store key", () => {
    const grouped = groupPatchesByTable(
      [{ op: "replace", path: ["activeId"], value: "t2" } as any],
      { activeId: "t2" },
      GROUP_CTX,
    );
    expect(grouped).toEqual({ client_prefs: { _: { activeId: "t2" } } });
  });

  it("ignores store keys with no dispatch mapping", () => {
    const grouped = groupPatchesByTable(
      [{ op: "replace", path: ["scratch", "x"], value: 1 } as any],
      {},
      GROUP_CTX,
    );
    expect(grouped).toEqual({});
  });
});

describe("auto-generated pending protection", () => {
  it("plants include, field and exclude entries from an action's patches", () => {
    const h = makeHarness();
    h.wrapped.poke(SERVER_ID);
    expect(h.state.pending[`items:${SERVER_ID}`]).toMatchObject({ type: "include" });

    h.wrapped.rename(SERVER_ID, "renamed");
    expect(h.state.pending[`items:${SERVER_ID}:title`]).toMatchObject({ type: "field", value: "renamed" });

    h.wrapped.drop(SERVER_ID);
    expect(h.state.pending[`items:${SERVER_ID}`]).toMatchObject({ type: "exclude" });
  });

  it("never records a deep mutation's leaf value as a field pending", () => {
    const h = makeHarness();
    h.wrapped.seedRow(SERVER_ID, { tags: ["a"] });
    h.wrapped.appendTag(SERVER_ID, "b");
    // The optimistic write lands...
    expect(h.state.items[SERVER_ID].tags).toEqual(["a", "b"]);
    // ...but plants no field lock: a deep patch's value is the LEAF ("b"),
    // and re-asserting it as the whole field on every server push would
    // corrupt the array into a scalar. Field protection requires assigning
    // the whole field; deep mutations are optimistic-only.
    expect(h.state.pending[`items:${SERVER_ID}:tags`]).toBeUndefined();
  });

  it("skips fields the registry declares unprotected", () => {
    const h = makeHarness();
    h.wrapped.seedRow(SERVER_ID, {});
    h.wrapped.setComments(SERVER_ID, [{ _id: "temp_1" }]);
    expect(h.state.items[SERVER_ID].comments).toEqual([{ _id: "temp_1" }]);
    expect(h.state.pending[`items:${SERVER_ID}:comments`]).toBeUndefined();
    // A protected field on the same row still locks.
    h.wrapped.rename(SERVER_ID, "renamed");
    expect(h.state.pending[`items:${SERVER_ID}:title`]).toMatchObject({ type: "field", value: "renamed" });
  });

  it("stamps the exact acknowledgement value onto sibling fields of a hide", () => {
    const h = makeHarness();
    h.wrapped.poke(SERVER_ID);
    h.wrapped.hide(SERVER_ID, 1234);
    expect(h.state.pending[`items:${SERVER_ID}:is_hidden`].hideAck).toBe(1234);
  });

  it("leaves sync() writes unprotected and undispatched", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => ({}));
    h.wrapped.localOnly(SERVER_ID);
    await sleep(5);
    expect(h.state.pending[`items:${SERVER_ID}`]).toBeUndefined();
    expect(h.dispatched).toHaveLength(0);
  });
});

describe("outbox", () => {
  it("dispatches without waiting for the durable enqueue to commit", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => ({}));
    h.holdEnqueue(true);

    h.wrapped.poke(SERVER_ID);

    await waitFor(() => h.dispatched.length === 1);
    // The row is still uncommitted — delivery never gates on storage.
    expect(h.outbox.size).toBe(0);
    h.releaseEnqueues();
    await waitFor(() => h.outbox.size === 0);
  });

  it("retires a row whose acknowledgement beat its own commit", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => ({}));
    h.holdEnqueue(true);

    h.wrapped.poke(SERVER_ID);
    await waitFor(() => h.dispatched.length === 1);
    // Acknowledged first, committed second: the delete waits for the commit.
    h.releaseEnqueues();
    await waitFor(() => h.outbox.size === 0);
  });

  it("keeps at most one row per coalesce key", async () => {
    const h = makeHarness();
    h.wrapped.setLayout("main", "a");
    h.wrapped.setLayout("main", "b");
    h.wrapped.setLayout("side", "c");

    await waitFor(() => [...h.outbox.values()].length === 2);
    const keys = [...h.outbox.values()].map((e) => e.coalesceKey).sort();
    expect(keys).toEqual(["setLayout:main", "setLayout:side"]);
    expect([...h.outbox.values()].find((e) => e.coalesceKey === "setLayout:main")!.args)
      .toEqual(["main", "b"]);
  });

  it("coalesces rows left by earlier page loads at drain time", async () => {
    const h = makeHarness();
    const now = Date.now();
    h.outbox.set("old", {
      id: "old", action: "setLayout", args: ["main", "a"], patches: {}, result: null,
      ts: now - 2, coalesceKey: "setLayout:main",
    });
    h.outbox.set("new", {
      id: "new", action: "setLayout", args: ["main", "b"], patches: {}, result: null,
      ts: now - 1, coalesceKey: "setLayout:main",
    });

    h.wireDispatch(async () => ({}));
    await waitFor(() => h.outbox.size === 0);
    expect(h.dispatched.map((d) => d.args)).toEqual([["main", "b"]]);
  });

  it("counts a boot attempt per failed replay and gives up at the cap", async () => {
    const h = makeHarness();
    h.outbox.set("e1", {
      id: "e1", action: "poke", args: [SERVER_ID], patches: {}, result: null,
      ts: Date.now(), attempts: MAX_OUTBOX_BOOT_ATTEMPTS - 2,
    });
    h.wireDispatch(async () => { throw new Error("network down"); });

    await waitFor(() => (h.outbox.get("e1")?.attempts ?? 0) === MAX_OUTBOX_BOOT_ATTEMPTS - 1);
    // One more boot: the entry hits the cap and is dropped, and the app
    // hears it as final, the way it hears a refusal: a write that will never
    // land must not stay painted as if it had.
    const reported: unknown[] = [];
    h.wrapped._setDispatchError((_action: string, error: unknown) => { reported.push(error); });
    h.wrapped._setDispatch(null);
    h.wireDispatch(async () => { throw new Error("network down"); });
    await waitFor(() => h.outbox.size === 0);
    const gaveUp = reported.filter((e) => e instanceof OutboxGaveUpError);
    expect(gaveUp).toHaveLength(1);
    expect(isPermanentDispatchError(gaveUp[0])).toBe(true);
    expect(String((gaveUp[0] as Error).message)).toContain("network down");
  });

  it("never re-dispatches a row whose direct send is still in flight", async () => {
    const h = makeHarness();
    let release: (() => void) | undefined;
    h.wireDispatch((_a, _args, _patches, result: any) => new Promise<unknown>((resolve) => {
      release = () => resolve({ commandId: result.commandId, status: "acknowledged", result: { _id: SERVER_ID } });
    }));
    // A receipt action: the row is parked before the send and settles only on
    // the ack. A drain fired mid-flight (a reconnect tick, the send's own
    // connection-state change) used to deliver the same command twice.
    const pending = h.wrapped.createThing("stub_1");
    await waitFor(() => h.dispatched.length === 1 && h.outbox.size === 1);
    h.wrapped._drainOutbox();
    await sleep(20);
    expect(h.dispatched.length).toBe(1);
    release!();
    await pending;
    await waitFor(() => h.outbox.size === 0);
    expect(h.dispatched.length).toBe(1);
  });

  it("re-drives a row whose direct send was stranded by a binding rotation", async () => {
    const h = makeHarness();
    // The first binding never answers; the row is parked and marked in flight.
    h.wireDispatch(() => new Promise<unknown>(() => {}));
    const pending = h.wrapped.createThing("stub_2");
    pending.catch(() => {});
    await waitFor(() => h.dispatched.length === 1 && h.outbox.size === 1);
    // A rotation replaces it with a binding that answers; the boot drain of
    // the successor must deliver the stranded row, not skip it as in flight.
    h.wrapped._setDispatch(null);
    h.wireDispatch(async (_a, _args, _patches, result: any) => ({
      commandId: result.commandId,
      status: "acknowledged",
      result: { _id: SERVER_ID },
    }));
    await waitFor(() => h.dispatched.length === 2);
    await waitFor(() => h.outbox.size === 0);
  });

  it("never counts an attempt on an opportunistic re-drive", async () => {
    const h = makeHarness();
    h.outbox.set("e1", {
      id: "e1", action: "poke", args: [SERVER_ID], patches: {}, result: null, ts: Date.now(), attempts: 2,
    });
    h.wrapped._setDispatch(async () => { throw new Error("network down"); });
    await sleep(20);
    h.wrapped._drainOutbox();
    await sleep(20);
    // The boot drain counted exactly one; the opportunistic pass counted none.
    expect(h.outbox.get("e1")!.attempts).toBe(3);
  });

  it("never drops a must-deliver write, however many boots fail", async () => {
    const h = makeHarness();
    h.outbox.set("e1", {
      id: "e1", action: "sendNote", args: [SERVER_ID], patches: {}, result: null,
      ts: Date.now(), attempts: MAX_OUTBOX_BOOT_ATTEMPTS + 3,
    });
    h.wireDispatch(async () => { throw new Error("network down"); });

    await waitFor(() => (h.outbox.get("e1")?.attempts ?? 0) === MAX_OUTBOX_BOOT_ATTEMPTS + 4);
    expect(h.outbox.has("e1")).toBe(true);
  });

  it("removes a row the server permanently refused", async () => {
    const h = makeHarness();
    h.outbox.set("e1", {
      id: "e1", action: "poke", args: [SERVER_ID], patches: {}, result: null, ts: Date.now(),
    });
    h.wireDispatch(async () => { throw new Error("Uncaught Error: nope"); });

    await waitFor(() => h.outbox.size === 0);
  });

  it("parks an unwired write and rejects its caller as parked", async () => {
    const h = makeHarness();
    let error: unknown;
    await h.wrapped.pokeAsync(SERVER_ID).catch((e: unknown) => { error = e; });
    expect(error).toBeInstanceOf(DispatchNotWiredError);
    expect((error as DispatchNotWiredError).parked).toBe(true);
    expect(h.outbox.size).toBe(1);
  });

  it("keeps a receipt command pending until its parked row drains", async () => {
    const h = makeHarness();
    const pending = h.wrapped.createThing("stub-1");
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });

    await waitFor(() => h.outbox.size === 1);
    expect(settled).toBe(false);

    const entry = [...h.outbox.values()][0];
    h.wireDispatch(async (_a, _args, _patches, result: any) => ({
      commandId: result.commandId,
      status: "acknowledged",
      result: { _id: SERVER_ID },
    }));

    await expect(pending).resolves.toEqual({ _id: SERVER_ID });
    expect(entry.result.commandId).toBeDefined();
    await waitFor(() => h.outbox.size === 0);
  });

  it("hands the command id to the dispatch function as its own argument", async () => {
    const h = makeHarness();
    h.wireDispatch(async (_a, _args, _patches, result: any) => ({
      commandId: result.commandId,
      status: "acknowledged",
      result: { _id: SERVER_ID },
    }));

    await h.wrapped.createThing("stub-1");

    const sent = h.dispatched[0]!;
    expect(sent.commandId).toBe(sent.result.commandId);
    expect(sent.commandId).toBeTruthy();
  });

  it("sends no command id for an action that carries no receipt", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => ({}));

    await h.wrapped.pokeAsync(SERVER_ID);

    expect(h.dispatched[0]!.commandId).toBeUndefined();
  });

  it("replays a parked receipt row under its original command id", async () => {
    const h = makeHarness();
    const commandId = "outbox-1";
    h.outbox.set(commandId, {
      id: commandId,
      action: "createThing",
      args: ["stub-1"],
      patches: {},
      result: { receiptActionVersion: 1, commandId, localResult: { stubId: "stub-1" } },
      ts: Date.now(),
    });
    h.wireDispatch(async (_a, _args, _patches, result: any) => ({
      commandId: result.commandId,
      status: "acknowledged",
      result: { _id: SERVER_ID },
    }));

    await waitFor(() => h.dispatched.length === 1);
    expect(h.dispatched[0]!.commandId).toBe(commandId);
  });

  it("rolls the optimistic row back when the server rejects the command", async () => {
    const h = makeHarness();
    h.wireDispatch(async (_a, _args, _patches, result: any) => ({
      commandId: result.commandId,
      status: "rejected",
      rejection: { code: "forbidden", message: "no" },
    }));

    await expect(h.wrapped.createThing("stub-1")).rejects.toThrow("no");
    expect(h.state.rolledBack).toEqual(["stub-1"]);
    expect(h.state.items["stub-1"]).toBeUndefined();
    await waitFor(() => h.outbox.size === 0);
  });

  it("reports the durable queue as drained only once it is verified empty", async () => {
    const h = makeHarness();
    expect(h.wrapped._hasBootOutboxDrained()).toBe(false);
    h.wireDispatch(async () => ({}));
    await waitFor(() => h.wrapped._hasBootOutboxDrained() === true);
  });
});

describe("a permanent refusal lifts the refused action's locks", () => {
  it("puts the prior value back and lets the next push land (live dispatch)", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => ({}));
    h.wrapped.seedRow(SERVER_ID, { title: "server" });
    await waitFor(() => h.outbox.size === 0);
    h.wireDispatch(async () => { throw new Error("Uncaught Error: not yours"); });
    h.wrapped.rename(SERVER_ID, "refused");
    expect(h.state.items[SERVER_ID].title).toBe("refused");
    await waitFor(() => h.state.pending[`items:${SERVER_ID}:title`] === undefined);
    expect(h.state.items[SERVER_ID].title).toBe("server");
  });

  // A follower's refused write already reached its host as a mut, held there
  // under a mirrored lock no echo will retire: the rollback rides the same tee,
  // field by field, naming the refused locks.
  it("offers the rollback to the replication tee with the refused locks", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => ({}));
    h.wrapped.seedRow(SERVER_ID, { title: "server" });
    await waitFor(() => h.outbox.size === 0);
    const teed: Array<{ name: string; patches: any[]; refused?: any[] }> = [];
    (h.wrapped as any)._setActionTee((name: string, patches: any[], _s: any, meta?: any) => teed.push({ name, patches, refused: meta?.refused }));
    h.wireDispatch(async () => { throw new Error("Uncaught Error: not yours"); });
    h.wrapped.rename(SERVER_ID, "refused");
    await waitFor(() => h.state.pending[`items:${SERVER_ID}:title`] === undefined);
    const rollback = teed.find((t) => t.refused);
    expect(rollback?.name).toBe("rename");
    expect(rollback?.patches).toEqual([{ op: "replace", path: ["items", SERVER_ID, "title"], value: "server" }]);
    expect(rollback?.refused?.map((l: any) => [l.key, l.value])).toEqual([[`items:${SERVER_ID}:title`, "refused"]]);
  });

  it("leaves a field a later write owns", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => ({}));
    h.wrapped.seedRow(SERVER_ID, { title: "server" });
    await waitFor(() => h.outbox.size === 0);
    let refuse!: (e: Error) => void;
    h.wireDispatch((a) => a === "rename" && !refuse
      ? new Promise((_, reject) => { refuse = reject; })
      : Promise.resolve({}));
    h.wrapped.rename(SERVER_ID, "first");
    await waitFor(() => !!refuse);
    h.wrapped.rename(SERVER_ID, "second");
    refuse(new Error("Uncaught Error: no"));
    await sleep(10);
    expect(h.state.items[SERVER_ID].title).toBe("second");
    expect(h.state.pending[`items:${SERVER_ID}:title`]).toMatchObject({ value: "second" });
  });

  it("lifts the locks of a parked row the server refuses on replay", async () => {
    const h = makeHarness();
    h.wrapped.seedRow(SERVER_ID, { title: "server" });
    h.wrapped.rename(SERVER_ID, "parked");
    expect(h.state.pending[`items:${SERVER_ID}:title`]).toBeDefined();
    h.wireDispatch(async (a) => {
      if (a === "rename") throw new Error("Uncaught Error: no");
      return {};
    });
    await waitFor(() => h.outbox.size === 0);
    expect(h.state.pending[`items:${SERVER_ID}:title`]).toBeUndefined();
    expect(h.state.items[SERVER_ID].title).toBe("server");
  });
});

// Writes in one millisecond (an undo walk replays its steps in one loop) can
// put the same value on one cell twice. A refusal must still know which lock
// is its own: matching on (key, ts, value) looped forever on a chain that led
// back to a refused lock, and handed a landed write's lock to a refused one.
describe("refusals of same-millisecond writes of one value", () => {
  const pinNow = (t: number) => {
    const real = Date.now;
    Date.now = () => t;
    return () => { Date.now = real; };
  };

  it("terminates, and leaves the landed write's value when the later two are refused", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => ({}));
    h.wrapped.seedRow(SERVER_ID, { title: "x" });
    await waitFor(() => h.outbox.size === 0);
    const refusals: Array<() => void> = [];
    let n = 0;
    h.wireDispatch((a) => {
      if (a !== "rename") return Promise.resolve({});
      n += 1;
      if (n === 1) return Promise.resolve({});
      return new Promise((_, reject) => refusals.push(() => reject(new Error("Uncaught Error: no"))));
    });
    const unpin = pinNow(Date.now() + 1000);
    try {
      h.wrapped.rename(SERVER_ID, "a");
      h.wrapped.rename(SERVER_ID, "x");
      h.wrapped.rename(SERVER_ID, "a");
    } finally { unpin(); }
    await waitFor(() => refusals.length === 2);
    refusals[0]!();
    await sleep(5);
    refusals[1]!();
    await sleep(10);
    expect(h.state.items[SERVER_ID].title).toBe("a");
    // The landed write's lock is not brought back: its send was acknowledged, so its value stands with no lock
    // (RC43 106499: a re-planted acked lock hid every later server value of the field).
    expect(h.state.pending[`items:${SERVER_ID}:title`]).toBeUndefined();
  });

  it("a refused write does not take a later landed write's identical lock", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => ({}));
    h.wrapped.seedRow(SERVER_ID, { title: "x" });
    await waitFor(() => h.outbox.size === 0);
    let refuse!: () => void;
    let n = 0;
    h.wireDispatch((a) => {
      if (a !== "rename") return Promise.resolve({});
      n += 1;
      if (n === 1) return new Promise((_, reject) => { refuse = () => reject(new Error("Uncaught Error: no")); });
      return Promise.resolve({});
    });
    const unpin = pinNow(Date.now() + 1000);
    try {
      h.wrapped.rename(SERVER_ID, "a");
      h.wrapped.rename(SERVER_ID, "y");
      h.wrapped.rename(SERVER_ID, "a");
    } finally { unpin(); }
    await waitFor(() => !!refuse && n === 3);
    await sleep(5);
    refuse();
    await sleep(10);
    // The server holds "a" (the third write landed); so does the row.
    expect(h.state.items[SERVER_ID].title).toBe("a");
    expect(h.state.pending[`items:${SERVER_ID}:title`]).toMatchObject({ value: "a" });
  });
});

describe("list and singleton locks from an action", () => {
  it("locks a list row by its _id and a singleton field by the empty id", () => {
    const h = makeHarness();
    h.wrapped.setVis("r2", "hidden");
    h.wrapped.setStatus("away");
    expect(h.state.pending["roster:r2:vis"]).toMatchObject({ type: "field", value: "hidden" });
    expect(h.state.pending["me::status"]).toMatchObject({ type: "field", value: "away" });
  });

  it("rolls both back when the server refuses", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => { throw new Error("Uncaught Error: no"); });
    h.wrapped.setVis("r2", "hidden");
    h.wrapped.setStatus("away");
    await waitFor(() => !h.state.pending["roster:r2:vis"] && !h.state.pending["me::status"]);
    expect(h.state.roster[1].vis).toBe("full");
    expect(h.state.me.status).toBe("online");
  });
});

describe("list membership from an action", () => {
  it("plants an include for an added row and an exclude for a removed one, by rowKey", () => {
    const h = makeHarness();
    h.wrapped.toggleMark("m2");
    h.wrapped.toggleMark("m1");
    expect(h.state.pending["marks:m2"]).toMatchObject({ type: "include" });
    expect(h.state.pending["marks:m1"]).toMatchObject({ type: "exclude" });
  });

  it("undoes a refused add and a refused remove", async () => {
    const h = makeHarness();
    h.wireDispatch(async () => { throw new Error("Uncaught Error: no"); });
    h.wrapped.toggleMark("m2");
    h.wrapped.toggleMark("m1");
    await waitFor(() => !h.state.pending["marks:m2"] && !h.state.pending["marks:m1"]);
    expect(h.state.marks.map((m: any) => m.message_id)).toEqual(["m1"]);
  });
});

describe("dispatch error classification", () => {
  it("treats a thrown backend function or bad args as permanent", () => {
    expect(isPermanentDispatchError(new Error("Uncaught Error: boom"))).toBe(true);
    expect(isPermanentDispatchError(new Error("ArgumentValidationError: bad"))).toBe(true);
    expect(isPermanentDispatchError(new Error("Could not find public function"))).toBe(true);
  });

  it("treats overload and timeouts as retryable", () => {
    expect(isPermanentDispatchError(new Error("Your request timed out"))).toBe(false);
    expect(isPermanentDispatchError(new Error("Try again later"))).toBe(false);
  });
});

describe("outbox failure disposition", () => {
  const isMustDeliver = makeIsMustDeliverEntry(new Set(["sendNote"]));
  const disposition = makeOutboxFailureDisposition(isMustDeliver);
  const entry = (over: Partial<OutboxEntry>): OutboxEntry => ({
    id: "e", action: "poke", args: [], patches: {}, result: null, ts: 1, ...over,
  });

  it("counts the attempt and keeps the row below the cap", () => {
    const d = disposition(entry({ attempts: 1 }));
    expect(d).toEqual({ keep: true, entry: expect.objectContaining({ attempts: 2 }) } as any);
  });

  it("gives up at the cap", () => {
    expect(disposition(entry({ attempts: MAX_OUTBOX_BOOT_ATTEMPTS - 1 })).keep).toBe(false);
  });

  it("keeps must-deliver and receipt-backed rows forever", () => {
    expect(disposition(entry({ action: "sendNote", attempts: 99 })).keep).toBe(true);
    expect(disposition(entry({
      attempts: 99,
      result: { receiptActionVersion: 1, commandId: "c1" },
    })).keep).toBe(true);
  });
});

describe("view guard", () => {
  const guardedConfig: PlatformConfig = {
    ...CONFIG,
    viewGuard: {
      fields: ["currentId"],
      // Only a declared write may move the view; clearing is always allowed.
      audit: (changes) => changes.filter((c) => c.to != null && !declared).map((c) => c.field),
    },
  };
  let declared = false;

  function guardedHarness() {
    let state: any;
    const set = (next: any) => { state = next; };
    const get = () => state;
    const api = { setState: (partial: any) => { state = { ...state, ...partial }; } };
    const wrapped = mutativeMiddleware(
      () => ({
        items: {} as Record<string, any>,
        pending: {} as Record<string, any>,
        currentId: null as string | null,
        select: action(function (this: any, id: string | null) { this.currentId = id; }),
      }),
      guardedConfig,
      { retryDelays: [] },
    )(set, get, api);
    state = wrapped;
    return { wrapped, get state() { return state; }, api };
  }

  it("reverts an undeclared view change and applies a declared one", () => {
    const h = guardedHarness();
    declared = false;
    h.wrapped.select(SERVER_ID);
    expect(h.state.currentId).toBeNull();

    declared = true;
    h.wrapped.select(SERVER_ID);
    expect(h.state.currentId).toBe(SERVER_ID);

    // Clearing needs no declaration — it cannot teleport anyone.
    declared = false;
    h.wrapped.select(null);
    expect(h.state.currentId).toBeNull();
  });

  it("polices raw setState the same way", () => {
    const h = guardedHarness();
    declared = false;
    h.api.setState({ currentId: OTHER_ID, items: {} });
    expect(h.state.currentId).toBeNull();
  });
});


// A Web Locks stand-in: request() holds a lock until release(name).
function fakeLocks() {
  const held = new Set<string>();
  const manager: LockManagerLike = {
    // As Web Locks do: the callback runs with the lock, or with null when
    // ifAvailable finds it taken.
    request: (name, opts, cb) => {
      if (opts?.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
      held.add(name);
      return Promise.resolve(cb({ name }));
    },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  };
  return { manager, held, release: (name: string) => held.delete(name) };
}

describe("outbox rows across windows", () => {
  it("a drain leaves a live sibling window's rows to that window", async () => {
    // Window A delivered its write and its undo; the rows still sit in the
    // shared table because storage is slow to delete them. Window B drains.
    const outbox = new Map<string, OutboxEntry>();
    const locks = fakeLocks();
    const a = makeHarness({ outbox, lockManager: locks.manager });
    a.wireDispatch(async () => ({}));
    a.wrapped.seedRow(SERVER_ID, { title: "before" });
    a.wrapped.rename(SERVER_ID, "after");
    await waitFor(() => a.dispatched.length === 2);
    const owner = [...outbox.values()][0]?.owner;
    expect(owner).toBeTruthy();
    expect(locks.held.has(`${OUTBOX_OWNER_LOCK_PREFIX}${owner}`)).toBe(true);
    // The deletes have not landed: put the delivered rows back as a stale read would see them.
    const stale = [...outbox.values()];
    await sleep(5);
    for (const row of stale) outbox.set(row.id, row);

    const b = makeHarness({ outbox, lockManager: locks.manager });
    b.wireDispatch(async () => ({}));
    await sleep(20);
    b.wrapped._drainOutbox();
    await sleep(20);
    // B re-sent nothing: replaying "after" here would land after A's later writes.
    expect(b.dispatched).toEqual([]);
    expect(outbox.size).toBe(stale.length);
  });

  it("a closed window's rows are replayed by the next drain", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const locks = fakeLocks();
    const a = makeHarness({ outbox, lockManager: locks.manager });
    // A never reaches the server, then goes away with its row parked.
    a.wireDispatch(() => new Promise(() => {}));
    a.wrapped.poke(SERVER_ID);
    await waitFor(() => outbox.size === 1);
    const owner = [...outbox.values()][0]!.owner!;
    locks.release(`${OUTBOX_OWNER_LOCK_PREFIX}${owner}`);

    const b = makeHarness({ outbox, lockManager: locks.manager });
    b.wireDispatch(async () => ({}));
    await waitFor(() => b.dispatched.some((d) => d.action === "poke"));
    await waitFor(() => outbox.size === 0);
  });

  it("without a lock manager every row stays drainable, as before", async () => {
    const outbox = new Map<string, OutboxEntry>();
    outbox.set("e1", {
      id: "e1", action: "poke", args: [SERVER_ID], patches: {}, result: null, ts: Date.now(), owner: "someone-else",
    });
    const b = makeHarness({ outbox, lockManager: null });
    b.wireDispatch(async () => ({}));
    await waitFor(() => b.dispatched.some((d) => d.action === "poke"));
  });
});
