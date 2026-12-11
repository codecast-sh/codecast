import { describe, expect, it } from "bun:test";
import { action, sync } from "./middleware";
import { createLocalFirstStore } from "./store";
import {
  buildMutUpdates,
  createReplicationFollower,
  createReplicationHost,
  type ReplicationChannel,
} from "./replicationRuntime";
import { heldCells, type ReplicationMessage } from "./replication";
import { lockSaw, SEEN_ABSENT, seenValue } from "./syncProtocol";
import type { PlatformConfig } from "./types";

// ---------------------------------------------------------------------------
// Harness: an async in-memory broadcast hub (BroadcastChannel-like: in-order,
// microtask-delivered, sender excluded) + a minimal app store on the real
// middleware, so the whole pipeline — action drafts, pending protection,
// patch tee, sync application — is the production code path.
// ---------------------------------------------------------------------------

function createHub() {
  const ports: Array<{ deliver: (msg: ReplicationMessage) => void }> = [];
  let dropNext = 0;
  return {
    dropNextBroadcast() {
      dropNext++;
    },
    channel(): ReplicationChannel {
      const subs = new Set<(msg: ReplicationMessage) => void>();
      const port = {
        deliver(msg: ReplicationMessage) {
          queueMicrotask(() => subs.forEach((cb) => cb(msg)));
        },
      };
      ports.push(port);
      return {
        post(msg) {
          if (dropNext > 0 && msg.type === "update") {
            dropNext--;
            return;
          }
          for (const p of ports) if (p !== port) p.deliver(msg);
        },
        onMessage(cb) {
          subs.add(cb);
          return () => subs.delete(cb);
        },
      };
    },
  };
}

const CONFIG: PlatformConfig = {
  dbName: "test",
  dbVersion: 1,
  registry: {
    sessions: { persistence: { kind: "collection", key: "sessions" }, localFirst: true },
    theme: { persistence: { kind: "meta", key: "theme" } },
  },
  syncRegistry: {
    sessions: { kind: "collection", isDelta: true },
    theme: { kind: "scalar" },
  },
};

const REPLICATED = ["sessions", "theme"];
const isCollection = (k: string) => k === "sessions";

function makeStore(cfg: PlatformConfig = CONFIG, options?: any) {
  const built = createLocalFirstStore(cfg, (_set: any, _get: any) => ({
    sessions: {} as Record<string, any>,
    theme: "dark" as string,
    pending: {} as Record<string, any>,
    // A server feed push (what a live query feeder does).
    feed: sync(function (this: any, rows: any[]) {
      built.syncEngine.syncTable(this, "sessions", rows, { isDelta: true });
    }),
    // A complete answer: rows it lacks are gone on the server.
    feedAll: sync(function (this: any, rows: any[]) {
      built.syncEngine.syncTable(this, "sessions", rows, { isDelta: false });
    }),
    // A complete answer for a scope (every row here): an in-scope row it
    // lacks is a server-side deletion, as an app's scoped feed prunes.
    feedScope: sync(function (this: any, rows: any[]) {
      built.syncEngine.syncTable(this, "sessions", rows, { isDelta: true, pruneAbsentScope: () => true });
    }),
    // Optimistic user gestures.
    rename: action(function (this: any, id: string, title: string) {
      const row = this.sessions[id];
      if (row) row.title = title;
    }),
    createRow: action(function (this: any, id: string) {
      this.sessions[id] = { _id: id, title: "new" };
    }),
    flag: action(function (this: any, id: string) {
      const row = this.sessions[id];
      if (row) row.flag = true;
    }),
    removeRow: action(function (this: any, id: string) {
      delete this.sessions[id];
    }),
    setTheme: action(function (this: any, theme: string) {
      this.theme = theme;
    }),
    // The replication applier every window wires (mirrors the app store's).
    _applyReplication: sync(function (this: any, updates: any[]) {
      for (const u of updates) {
        if (u.hasValue) {
          built.syncEngine.syncTable(this, u.key, u.value, { kind: "scalar" });
          continue;
        }
        if (u.upserts?.length) {
          built.syncEngine.syncTable(this, u.key, u.upserts, { isDelta: true, force: true });
        }
        for (const id of u.removes ?? []) {
          if (this.pending[`${u.key}:${id}`]?.type === "include") continue;
          if (this[u.key]?.[id] !== undefined) delete this[u.key][id];
        }
      }
    }),
  }), options);
  return built;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 1));

// An outbox several windows share, as a Map: its update edits a row in one
// step and leaves a removed row removed (OutboxUpdateFn).
function mapUpdate(outbox: Map<string, any>) {
  return async (id: string, edit: (e: any) => any) => {
    const cur = outbox.get(id);
    const next = cur && edit(structuredClone(cur));
    if (next) outbox.set(id, next);
  };
}

function wireHost(hub: ReturnType<typeof createHub>, id = "host") {
  const store = makeStore();
  const channel = hub.channel();
  const host = createReplicationHost({
    hostId: id,
    channel,
    getState: () => store.useStore.getState(),
    replicatedKeys: REPLICATED,
    isCollectionKey: isCollection,
    applyUpdates: (updates) => (store.useStore.getState() as any)._applyReplication(updates),
  });
  // The host's write-through tee (production wraps the IDB write with this).
  (store.useStore.getState() as any)._setIDBWrite((patches: any[], state: any) => {
    host.tee(patches, state);
  });
  return { store, host };
}

function wireFollower(hub: ReturnType<typeof createHub>, id: string, onOwnEcho?: (updates: any[]) => void) {
  const store = makeStore();
  const channel = hub.channel();
  const follower = createReplicationFollower({
    selfId: id,
    channel,
    replicatedKeys: REPLICATED,
    isCollectionKey: isCollection,
    applyUpdates: (updates) => (store.useStore.getState() as any)._applyReplication(updates),
    getState: () => store.useStore.getState(),
    helloRetryMs: 5,
    onOwnEcho,
  });
  (store.useStore.getState() as any)._setActionTee(
    (name: string, patches: any[], state: any) => follower.mutTee(name, patches, state),
  );
  return { store, follower };
}

const rows = (s: any) => s.useStore.getState().sessions;

describe("replication runtime", () => {
  it("snapshot on join, then live host feeds converge to followers", async () => {
    const hub = createHub();
    const h = wireHost(hub);
    (h.store.useStore.getState() as any).feed([{ _id: "a", title: "A", updated_at: 1 }]);

    const f = wireFollower(hub, "w2");
    await tick();
    expect(f.follower.synced()).toBe(true);
    expect(rows(f.store).a.title).toBe("A");

    (h.store.useStore.getState() as any).feed([{ _id: "b", title: "B", updated_at: 1 }]);
    await tick();
    expect(rows(f.store).b.title).toBe("B");
    expect(f.store.useStore.getState().theme).toBe("dark");
  });

  it("soak 881: a follower applies the host's rollback of its own refused write, though own echoes are otherwise skipped", async () => {
    const hub = createHub();
    const h = wireHost(hub);
    (h.store.useStore.getState() as any).feed([{ _id: "a", title: "A", updated_at: 1 }]);
    const f = wireFollower(hub, "w1");
    await tick();
    expect(f.follower.synced()).toBe(true);
    // A relay that reached the follower after its refused write's lock was
    // released: the host's mirror of the refused value, held.
    (f.store.useStore.getState() as any)._applyReplication([{ key: "sessions", upserts: [{ _id: "a", title: "X", updated_at: 1 }], held: { a: ["title"] } }]);
    expect(rows(f.store).a.title).toBe("X");
    // The host's rollback of the follower's write, relayed with the follower as its origin.
    hub.channel().post({ type: "update", hostId: "host", seq: h.host.seq() + 1, origin: "w1", updates: [{ key: "sessions", upserts: [{ _id: "a", title: "A", updated_at: 1 }], rollback: true }] } as any);
    await tick();
    expect(rows(f.store).a.title).toBe("A");
  });

  it("host feed pushes ship only the rows that changed, not the whole table", async () => {
    const hub = createHub();
    const posted: ReplicationMessage[] = [];
    const h = wireHost(hub);
    // Tap what the host posts: wrap its channel by observing a follower-side hub port.
    const tap = hub.channel();
    tap.onMessage((m) => posted.push(m));
    (h.store.useStore.getState() as any).feed([
      { _id: "a", title: "A", updated_at: 1 },
      { _id: "b", title: "B", updated_at: 1 },
      { _id: "c", title: "C", updated_at: 1 },
    ]);
    await tick();
    // Second push changes ONE row; the table object is replaced wholesale.
    (h.store.useStore.getState() as any).feed([{ _id: "b", title: "B2", updated_at: 2 }]);
    await tick();
    const updates = posted.filter((m): m is Extract<ReplicationMessage, { type: "update" }> => m.type === "update");
    const last = updates[updates.length - 1].updates.find((u) => u.key === "sessions")!;
    expect(last.upserts?.map((r: any) => r._id)).toEqual(["b"]);
    expect(last.removes).toBeUndefined();
  });

  it("a follower hears the host's echo of its own write, without applying it", async () => {
    const hub = createHub();
    const h = wireHost(hub);
    (h.store.useStore.getState() as any).feed([{ _id: "a", title: "A", updated_at: 1 }]);
    const echoes: any[][] = [];
    const f = wireFollower(hub, "w1", (updates) => echoes.push(updates));
    await tick();
    (f.store.useStore.getState() as any).rename("a", "mine");
    await tick();
    await tick();
    expect(rows(h.store).a.title).toBe("mine");
    expect(echoes.length).toBe(1);
    expect(echoes[0]!.find((u: any) => u.key === "sessions")).toBeTruthy();
  });

  it("a follower's optimistic action reaches the host and other followers", async () => {
    const hub = createHub();
    const h = wireHost(hub);
    (h.store.useStore.getState() as any).feed([{ _id: "a", title: "A", updated_at: 1 }]);
    const f1 = wireFollower(hub, "w1");
    const f2 = wireFollower(hub, "w2");
    await tick();

    (f1.store.useStore.getState() as any).rename("a", "renamed");
    await tick();
    await tick();
    expect(rows(h.store).a.title).toBe("renamed");
    expect(rows(f2.store).a.title).toBe("renamed");
    // Origin keeps its pending field lock (its echo was skipped).
    expect(f1.store.useStore.getState().pending["sessions:a:title"]?.type).toBe("field");
    // The host mirrors the follower's unconfirmed write under the follower's lock id (F17).
    expect(h.store.useStore.getState().pending["sessions:a:title"]).toMatchObject({ type: "field", value: "renamed" });
  });

  it("origin pending survives a stale broadcast; echo retires it", async () => {
    const hub = createHub();
    const h = wireHost(hub);
    (h.store.useStore.getState() as any).feed([{ _id: "a", title: "old", updated_at: 1 }]);
    const f = wireFollower(hub, "w1");
    await tick();

    (f.store.useStore.getState() as any).rename("a", "mine");
    // A stale feed push on the host (pre-write server state) must not clobber
    // the origin's optimistic value.
    (h.store.useStore.getState() as any).feed([{ _id: "a", title: "old", updated_at: 1 }]);
    await tick();
    await tick();
    expect(rows(f.store).a.title).toBe("mine");
    // The echo (server accepted the write) retires the lock everywhere.
    (h.store.useStore.getState() as any).feed([{ _id: "a", title: "mine", updated_at: 2 }]);
    await tick();
    expect(rows(f.store).a.title).toBe("mine");
    expect(f.store.useStore.getState().pending["sessions:a:title"]).toBeUndefined();
  });

  it("row creation and removal propagate both directions", async () => {
    const hub = createHub();
    const h = wireHost(hub);
    const f = wireFollower(hub, "w1");
    await tick();

    (f.store.useStore.getState() as any).createRow("n1");
    await tick();
    await tick();
    expect(rows(h.store).n1.title).toBe("new");

    (h.store.useStore.getState() as any).removeRow("n1");
    await tick();
    // Origin's include-pending keeps its optimistic row until the server
    // acknowledges; a peer's delete does not tear it out from under it.
    expect(rows(f.store).n1).toBeDefined();

    // A host-side removal of an ordinary row does reach followers.
    (h.store.useStore.getState() as any).feed([{ _id: "x", title: "X", updated_at: 1 }]);
    await tick();
    expect(rows(f.store).x).toBeDefined();
    (h.store.useStore.getState() as any).removeRow("x");
    await tick();
    expect(rows(f.store).x).toBeUndefined();
  });

  it("scalar keys replicate", async () => {
    const hub = createHub();
    const h = wireHost(hub);
    const f = wireFollower(hub, "w1");
    await tick();
    (h.store.useStore.getState() as any).setTheme("light");
    await tick();
    expect(f.store.useStore.getState().theme).toBe("light");

    (f.store.useStore.getState() as any).setTheme("solarized");
    await tick();
    await tick();
    expect(h.store.useStore.getState().theme).toBe("solarized");
  });

  it("a dropped broadcast forces resync and the follower still converges", async () => {
    const hub = createHub();
    const h = wireHost(hub);
    const f = wireFollower(hub, "w1");
    await tick();
    expect(f.follower.synced()).toBe(true);

    hub.dropNextBroadcast();
    (h.store.useStore.getState() as any).feed([{ _id: "lost", title: "L", updated_at: 1 }]);
    (h.store.useStore.getState() as any).feed([{ _id: "next", title: "N", updated_at: 1 }]);
    await tick();
    await tick(); // hello retry (5ms) + snapshot
    await new Promise((r) => setTimeout(r, 15));
    expect(f.follower.synced()).toBe(true);
    expect(rows(f.store).lost?.title).toBe("L");
    expect(rows(f.store).next?.title).toBe("N");
  });

  it("host restart (new hostId) resyncs followers", async () => {
    const hub = createHub();
    const h1 = wireHost(hub, "h1");
    (h1.store.useStore.getState() as any).feed([{ _id: "a", title: "A", updated_at: 1 }]);
    const f = wireFollower(hub, "w1");
    await tick();
    expect(rows(f.store).a).toBeDefined();

    h1.host.stop();
    const h2 = wireHost(hub, "h2");
    (h2.store.useStore.getState() as any).feed([
      { _id: "a", title: "A", updated_at: 1 },
      { _id: "b", title: "B", updated_at: 1 },
    ]);
    await tick();
    await new Promise((r) => setTimeout(r, 15));
    expect(f.follower.synced()).toBe(true);
    expect(rows(f.store).b?.title).toBe("B");
  });

  it("tester F13: a resync drops a row the new host never had, and keeps the window's own create", async () => {
    // A host broadcast a row and died before it was durable; the new host's
    // snapshot lacks it. A resync that only upserted kept it in the follower
    // until reload. The follower's own create, under its include lock, stays.
    const hub = createHub();
    const h1 = wireHost(hub, "h1");
    const f = wireFollower(hub, "w1");
    await tick();
    (h1.store.useStore.getState() as any).feed([{ _id: "ghost", title: "G", updated_at: 1 }]);
    await tick();
    expect(rows(f.store).ghost).toBeDefined();

    h1.host.stop();
    (f.store.useStore.getState() as any).createRow("mine");
    const h2 = wireHost(hub, "h2");
    (h2.store.useStore.getState() as any).feed([{ _id: "a", title: "A", updated_at: 1 }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(f.follower.synced()).toBe(true);
    expect(rows(f.store).ghost).toBeUndefined();
    expect(rows(f.store).a?.title).toBe("A");
    expect(rows(f.store).mine).toBeDefined();
  });

  it("tester F8: a follower's retry drops a cell the host wrote after the follower's write was placed", async () => {
    // The follower's send failed once; the host's user then wrote the same
    // cell and landed first. The retry used to land last and put the
    // follower's older value back on the server.
    const cfg: PlatformConfig = {
      ...CONFIG,
      registry: { ...CONFIG.registry, sessions: { ...CONFIG.registry.sessions, dispatchTable: { table: "sessions", kind: "collection" } } },
    };
    const SID = "s".repeat(32);
    const hub = createHub();
    const server: Record<string, any> = {};
    const apply = (patches: any) => { for (const [id, f] of Object.entries(patches?.sessions ?? {})) server[id] = { ...(server[id] ?? {}), ...(f as any) }; };
    const H = makeStore(cfg, { retryDelays: [], lockManager: null });
    const hostCh = hub.channel();
    const host = createReplicationHost({
      hostId: "h", channel: hostCh, getState: () => H.useStore.getState(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
      applyUpdates: (u) => (H.useStore.getState() as any)._applyReplication(u),
      onPeerWrite: (u) => (H.useStore.getState() as any)._notePeerWrite(u, true),
    });
    (H.useStore.getState() as any)._setIDBWrite((p: any[], st: any, meta: any) => host.tee(p, st, meta));
    (H.useStore.getState() as any)._setDispatch(async (_a: string, _args: any, patches: any) => { apply(patches); return {}; });
    const F = makeStore(cfg, { retryDelays: [30], lockManager: null });
    const follower = createReplicationFollower({
      selfId: "w1", channel: hub.channel(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
      applyUpdates: (u) => (F.useStore.getState() as any)._applyReplication(u),
      getState: () => F.useStore.getState(), helloRetryMs: 5,
      onOwnEcho: (u) => (F.useStore.getState() as any)._noteOwnEcho(u),
      onPeerWrite: (u) => (F.useStore.getState() as any)._notePeerWrite(u, false),
    });
    (F.useStore.getState() as any)._setActionTee((n: string, p: any[], st: any) => follower.mutTee(n, p, st));
    const outbox = new Map<string, any>();
    (F.useStore.getState() as any)._setOutbox(
      async (e: any) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()],
    );
    let failFirst = true;
    (F.useStore.getState() as any)._setDispatch(async (_a: string, _args: any, patches: any) => {
      if (failFirst) { failFirst = false; throw new Error("network down"); }
      apply(patches);
      return {};
    });
    (H.useStore.getState() as any).feed([{ _id: SID, title: "t", updated_at: 1 }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(F.useStore.getState().sessions[SID]?.title).toBe("t");
    (F.useStore.getState() as any).rename(SID, "follower");
    await new Promise((r) => setTimeout(r, 5));
    (H.useStore.getState() as any).rename(SID, "host");
    await new Promise((r) => setTimeout(r, 60));
    expect(server[SID]?.title).toBe("host");
    expect(F.useStore.getState().sessions[SID].title).toBe("host");
    expect(F.useStore.getState().pending[`sessions:${SID}:title`]).toBeUndefined();
  });

  // F23b: the follower's own write, still unanswered, is overtaken by a newer
  // host write of the cell. The engine guesses it settled. By default it
  // lands; an app that retires locks itself never retires a landed lock (a
  // refusal arriving later would leave it pinned), so there it is released.
  for (const landLocksOnAck of [true, false]) it(`tester F23b: a peer's newer write settles the older unanswered lock (landLocksOnAck ${landLocksOnAck})`, async () => {
    const cfg: PlatformConfig = {
      ...CONFIG,
      landLocksOnAck,
      registry: { ...CONFIG.registry, sessions: { ...CONFIG.registry.sessions, dispatchTable: { table: "sessions", kind: "collection" } } },
    };
    const SID = "z".repeat(32);
    const hub = createHub();
    const H = makeStore(cfg, { retryDelays: [], lockManager: null });
    const host = createReplicationHost({
      hostId: "h", channel: hub.channel(), getState: () => H.useStore.getState(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
      applyUpdates: (u) => (H.useStore.getState() as any)._applyReplication(u),
      onPeerWrite: (u) => (H.useStore.getState() as any)._notePeerWrite(u, true),
    });
    (H.useStore.getState() as any)._setIDBWrite((p: any[], st: any, meta: any) => host.tee(p, st, meta));
    (H.useStore.getState() as any)._setDispatch(() => new Promise(() => {}));
    const F = makeStore(cfg, { retryDelays: [], lockManager: null });
    const follower = createReplicationFollower({
      selfId: "w1", channel: hub.channel(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
      applyUpdates: (u) => (F.useStore.getState() as any)._applyReplication(u),
      getState: () => F.useStore.getState(), helloRetryMs: 5,
      onOwnEcho: (u) => (F.useStore.getState() as any)._noteOwnEcho(u),
      onPeerWrite: (u) => (F.useStore.getState() as any)._notePeerWrite(u, false),
    });
    (F.useStore.getState() as any)._setActionTee((n: string, p: any[], st: any, meta: any) => follower.mutTee(n, p, st, meta));
    const outbox = new Map<string, any>();
    (F.useStore.getState() as any)._setOutbox(async (e: any) => { outbox.set(e.id, e); }, async (id: string) => { outbox.delete(id); }, async () => [...outbox.values()], mapUpdate(outbox));
    (F.useStore.getState() as any)._setDispatch(() => new Promise(() => {}));
    (H.useStore.getState() as any).feed([{ _id: SID, title: "t", updated_at: 1 }]);
    await tick();
    (F.useStore.getState() as any).rename(SID, "follower");
    await tick();
    // A peer's newer write of the cell, as the host relays it (before its row
    // is applied here, which would retire a landed lock at once anyway).
    (F.useStore.getState() as any)._notePeerWrite([{ key: "sessions", upserts: [{ _id: SID, title: "host" }], wrote: { [SID]: ["title"] }, ts: Date.now() + 60_000 }], false);
    const lock = (F.useStore.getState() as any).pending[`sessions:${SID}:title`];
    if (landLocksOnAck) expect(lock).toMatchObject({ value: "follower", landed: true });
    else expect(lock).toBeUndefined();
  });

  it("tester F16: a host write of another field of the row does not supersede the follower's write", async () => {
    // The follower's send failed once; the host's user then wrote the same
    // cell and landed first. The retry used to land last and put the
    // follower's older value back on the server.
    const cfg: PlatformConfig = {
      ...CONFIG,
      registry: { ...CONFIG.registry, sessions: { ...CONFIG.registry.sessions, dispatchTable: { table: "sessions", kind: "collection" } } },
    };
    const SID = "s".repeat(32);
    const hub = createHub();
    const server: Record<string, any> = {};
    const apply = (patches: any) => { for (const [id, f] of Object.entries(patches?.sessions ?? {})) server[id] = { ...(server[id] ?? {}), ...(f as any) }; };
    const H = makeStore(cfg, { retryDelays: [], lockManager: null });
    const hostCh = hub.channel();
    const host = createReplicationHost({
      hostId: "h", channel: hostCh, getState: () => H.useStore.getState(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
      applyUpdates: (u) => (H.useStore.getState() as any)._applyReplication(u),
      onPeerWrite: (u) => (H.useStore.getState() as any)._notePeerWrite(u, true),
    });
    (H.useStore.getState() as any)._setIDBWrite((p: any[], st: any, meta: any) => host.tee(p, st, meta));
    (H.useStore.getState() as any)._setDispatch(async (_a: string, _args: any, patches: any) => { apply(patches); return {}; });
    const F = makeStore(cfg, { retryDelays: [30], lockManager: null });
    const follower = createReplicationFollower({
      selfId: "w1", channel: hub.channel(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
      applyUpdates: (u) => (F.useStore.getState() as any)._applyReplication(u),
      getState: () => F.useStore.getState(), helloRetryMs: 5,
      onOwnEcho: (u) => (F.useStore.getState() as any)._noteOwnEcho(u),
      onPeerWrite: (u) => (F.useStore.getState() as any)._notePeerWrite(u, false),
    });
    (F.useStore.getState() as any)._setActionTee((n: string, p: any[], st: any) => follower.mutTee(n, p, st));
    const outbox = new Map<string, any>();
    (F.useStore.getState() as any)._setOutbox(
      async (e: any) => { outbox.set(e.id, structuredClone(e)); },
      async (id: string) => { outbox.delete(id); },
      async () => [...outbox.values()],
    );
    let failFirst = true;
    (F.useStore.getState() as any)._setDispatch(async (_a: string, _args: any, patches: any) => {
      if (failFirst) { failFirst = false; throw new Error("network down"); }
      apply(patches);
      return {};
    });
    (H.useStore.getState() as any).feed([{ _id: SID, title: "t", updated_at: 1 }]);
    await new Promise((r) => setTimeout(r, 10));
    expect(F.useStore.getState().sessions[SID]?.title).toBe("t");
    (F.useStore.getState() as any).rename(SID, "follower");
    await new Promise((r) => setTimeout(r, 5));
    (H.useStore.getState() as any).flag(SID);
    await new Promise((r) => setTimeout(r, 60));
    expect(server[SID]?.title).toBe("follower");
    expect(server[SID]?.flag).toBe(true);
    expect(F.useStore.getState().sessions[SID].title).toBe("follower");
  });

  it("review 4: an echo places only the send it answers, not a later send of the same value", () => {
    const cfg: PlatformConfig = {
      ...CONFIG,
      registry: { ...CONFIG.registry, sessions: { ...CONFIG.registry.sessions, dispatchTable: { table: "sessions", kind: "collection" } } },
    };
    const SID = "q".repeat(32);
    const F = makeStore(cfg, { retryDelays: [], lockManager: null });
    const outbox = new Map<string, any>();
    const st = () => F.useStore.getState() as any;
    st()._setOutbox(async (e: any) => { outbox.set(e.id, e); }, async (id: string) => { outbox.delete(id); }, async () => [...outbox.values()], mapUpdate(outbox));
    st()._setDispatch(() => new Promise(() => {}));
    st().feed([{ _id: SID, title: "t", updated_at: 1 }]);
    st().rename(SID, "a");
    st().rename(SID, "b");
    st().rename(SID, "a");
    // The host applied the first mut only, then a peer wrote the title.
    st()._noteOwnEcho([{ key: "sessions", upserts: [{ _id: SID, title: "a" }], wrote: { [SID]: ["title"] } }]);
    st()._notePeerWrite([{ key: "sessions", upserts: [{ _id: SID, title: "peer" }], wrote: { [SID]: ["title"] } }], false);
    expect(st().pending[`sessions:${SID}:title`]).toMatchObject({ value: "a" });
    expect(st().pending[`sessions:${SID}:title`].landed).toBeUndefined();
  });

  it("multitab 147: a write made after another window's write is stamped after it", async () => {
    const cfg: PlatformConfig = {
      ...CONFIG,
      registry: { ...CONFIG.registry, sessions: { ...CONFIG.registry.sessions, dispatchTable: { table: "sessions", kind: "collection" } } },
    };
    const SID = "z".repeat(32);
    const F = makeStore(cfg, { retryDelays: [], lockManager: null });
    const outbox = new Map<string, any>();
    const st = () => F.useStore.getState() as any;
    st()._setOutbox(async (e: any) => { outbox.set(e.id, e); }, async (id: string) => { outbox.delete(id); }, async () => [...outbox.values()], mapUpdate(outbox));
    st()._setDispatch(() => new Promise(() => {}));
    st().feed([{ _id: SID, title: "t", updated_at: 1 }]);
    const peerTs = Date.now() + 60_000;
    st()._notePeerWrite([{ key: "sessions", upserts: [{ _id: SID, title: "peer" }], wrote: { [SID]: ["title"] }, ts: peerTs }], false);
    st().rename(SID, "mine");
    await new Promise((r) => setTimeout(r, 10));
    expect([...outbox.values()].every((e) => e.ts > peerTs)).toBe(true);
  });

  describe("multi-window outbox campaign", () => {
    const cfg: PlatformConfig = {
      ...CONFIG,
      registry: { ...CONFIG.registry, sessions: { ...CONFIG.registry.sessions, dispatchTable: { table: "sessions", kind: "collection" } } },
    };
    const SID = "m".repeat(32);
    function host(pending: Record<string, any> = {}) {
      const H = makeStore(cfg, { retryDelays: [], lockManager: null });
      const outbox = new Map<string, any>();
      const sent: any[] = [];
      const st = () => H.useStore.getState() as any;
      st()._setOutbox(async (e: any) => { outbox.set(e.id, e); }, async (id: string) => { outbox.delete(id); }, async () => [...outbox.values()], mapUpdate(outbox));
      st()._setDispatch((_a: string, _args: any, patches: any) => { sent.push(patches); return new Promise(() => {}); });
      st().feed([{ _id: SID, title: "s", updated_at: 1 }]);
      if (Object.keys(pending).length) H.useStore.setState({ pending: { ...st().pending, ...pending } } as any);
      return { st, outbox, sent };
    }

    it("44: a follower's mut that carries this window's unconfirmed value of another field is no echo of it", () => {
      const { st } = host();
      st().flag(SID);
      const mut = [{ key: "sessions", upserts: [{ _id: SID, title: "f", flag: true, updated_at: 1 }], wrote: { [SID]: ["title"] } }];
      st()._notePeerWrite(mut, true);
      st()._applyReplication(mut);
      expect(st().pending[`sessions:${SID}:flag`]).toMatchObject({ value: true });
      st().feed([{ _id: SID, title: "f", flag: false, updated_at: 1 }]);
      expect(st().sessions[SID].flag).toBe(true);
    });

    it("838: on a follower, a host write that carries this window's unconfirmed value of another field is no echo of it", () => {
      const { st } = host();
      st().flag(SID);
      const act = [{ key: "sessions", upserts: [{ _id: SID, title: "h", flag: true, updated_at: 1 }], wrote: { [SID]: ["title"] } }];
      st()._notePeerWrite(act, false);
      st()._applyReplication(act);
      expect(st().pending[`sessions:${SID}:flag`]).toMatchObject({ value: true });
      st().feed([{ _id: SID, title: "h", flag: false, updated_at: 1 }]);
      expect(st().sessions[SID].flag).toBe(true);
    });

    it("review2-1: a peer write placed after this window's delivered write of the cell keeps its place", async () => {
      const H = makeStore(cfg, { retryDelays: [], lockManager: { request: (_n: string, _o: unknown, cb: (lock: unknown) => unknown) => Promise.resolve(cb({})), query: async () => ({ held: [] }) } });
      const outbox = new Map<string, any>();
      const sent: any[] = [];
      const st = () => H.useStore.getState() as any;
      st()._setOutbox(async (e: any) => { outbox.set(e.id, e); }, async (id: string) => { outbox.delete(id); }, async () => [...outbox.values()], mapUpdate(outbox));
      st()._setDispatch(async (_a: string, _args: any, patches: any) => { sent.push(patches); return {}; });
      st().feed([{ _id: SID, title: "s", updated_at: 1 }]);
      st().rename(SID, "mine");
      await new Promise((r) => setTimeout(r, 10));
      // The peer wrote after seeing ours, so its stamp follows ours; it died with the write parked.
      const peerTs = Date.now() + 1000;
      st()._notePeerWrite([{ key: "sessions", upserts: [{ _id: SID, title: "peer", updated_at: 1 }], wrote: { [SID]: ["title"] }, ts: peerTs }], false);
      outbox.set("peer", { id: "peer", action: "rename", args: [SID, "peer"], patches: { sessions: { [SID]: { title: "peer" } } }, ts: peerTs, owner: "dead" });
      st()._drainOutbox();
      await new Promise((r) => setTimeout(r, 10));
      expect(sent.at(-1)).toEqual({ sessions: { [SID]: { title: "peer" } } });
    });

    it("review2-2: this window's newer delivered write trims a row a live sibling parked, so a reload cannot replay it", async () => {
      const { st, outbox } = host();
      st()._drainOutbox();
      await new Promise((r) => setTimeout(r, 5));
      const bTs = Date.now();
      const mut = [{ key: "sessions", upserts: [{ _id: SID, title: "older", updated_at: 1 }], wrote: { [SID]: ["title"] }, ts: bTs }];
      st()._notePeerWrite(mut, true);
      st()._applyReplication(mut);
      outbox.set("b", { id: "b", action: "rename", args: [SID, "older"], patches: { sessions: { [SID]: { title: "older" } } }, ts: bTs, owner: "b" });
      st()._setDispatch(async () => ({}));
      st().rename(SID, "newer");
      await new Promise((r) => setTimeout(r, 20));
      expect(outbox.get("b")?.patches?.sessions?.[SID]?.title).toBeUndefined();
    });

    it("90: a peer's write is newer than a lock an earlier page left on that cell", () => {
      const { st } = host({ [`sessions:${SID}:title`]: { type: "field", value: "earlier", ts: 1, lock: "gone.1" } });
      const mut = [{ key: "sessions", upserts: [{ _id: SID, title: "peer", updated_at: 1 }], wrote: { [SID]: ["title"] } }];
      st()._notePeerWrite(mut, true);
      st()._applyReplication(mut);
      expect(st().sessions[SID].title).toBe("peer");
    });

    it("147: a peer's write trims an earlier page's row this window reads only later", async () => {
      const { st, outbox, sent } = host();
      st()._notePeerWrite([{ key: "sessions", upserts: [{ _id: SID, title: "peer", updated_at: 1 }], wrote: { [SID]: ["title"] }, ts: Date.now() }], true);
      outbox.set("old", { id: "old", action: "rename", args: [SID, "older"], patches: { sessions: { [SID]: { title: "older" } } }, ts: Date.now() - 1000, owner: "gone" });
      st()._drainOutbox();
      await new Promise((r) => setTimeout(r, 10));
      expect(sent.some((p) => p?.sessions?.[SID]?.title === "older")).toBe(false);
    });
  });

  describe("tester F17: the host mirrors a follower's unconfirmed write", () => {
    // A follower's write was applied on the host as a plain sync: a server
    // push from before it put the old value back on the host's screen, and
    // the host's user setting it back changed nothing and sent nothing.
    const cfg: PlatformConfig = {
      ...CONFIG,
      registry: { ...CONFIG.registry, sessions: { ...CONFIG.registry.sessions, dispatchTable: { table: "sessions", kind: "collection" } } },
    };
    function pair(opts: { hostRefuses?: boolean; hostDispatch?: (...a: any[]) => Promise<any>; hostRetryDelays?: number[] } = {}) {
      const hub = createHub();
      const H = makeStore(cfg, { retryDelays: opts.hostRetryDelays ?? [], lockManager: null });
      const host = createReplicationHost({
        hostId: "h", channel: hub.channel(), getState: () => H.useStore.getState(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
        applyUpdates: (u) => (H.useStore.getState() as any)._applyReplication(u),
        onPeerWrite: (u) => (H.useStore.getState() as any)._notePeerWrite(u, true),
      });
      (H.useStore.getState() as any)._setIDBWrite((p: any[], st: any, meta: any) => host.tee(p, st, meta));
      // With hostRefuses, the host's sends wait for the test to refuse them (hostFails).
      const hostFails: Array<(e: any) => void> = [];
      (H.useStore.getState() as any)._setDispatch(opts.hostDispatch ?? (() => (opts.hostRefuses ? new Promise((_res, rej) => { hostFails.push(rej); }) : Promise.resolve({}))));
      const F = makeStore(cfg, { retryDelays: [], lockManager: null });
      const outbox = new Map<string, any>();
      (F.useStore.getState() as any)._setOutbox(async (e: any) => { outbox.set(e.id, e); }, async (id: string) => { outbox.delete(id); }, async () => [...outbox.values()], mapUpdate(outbox));
      const follower = createReplicationFollower({
        selfId: "w1", channel: hub.channel(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
        applyUpdates: (u) => (F.useStore.getState() as any)._applyReplication(u),
        getState: () => F.useStore.getState(), helloRetryMs: 5,
        onOwnEcho: (u) => (F.useStore.getState() as any)._noteOwnEcho(u),
        onPeerWrite: (u) => (F.useStore.getState() as any)._notePeerWrite(u, false),
      });
      (F.useStore.getState() as any)._setActionTee((n: string, p: any[], st: any, meta: any) => follower.mutTee(n, p, st, meta));
      const answers: Array<(v: any) => void> = [];
      const fails: Array<(e: any) => void> = [];
      (F.useStore.getState() as any)._setDispatch(() => new Promise((res, rej) => { answers.push(res); fails.push(rej); }));
      return { H, F, answers, fails, hostFails, hub };
    }
    const SID = "k".repeat(32);
    const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
    const title = (s: any) => s.useStore.getState().sessions[SID]?.title;
    const lockOn = (s: any) => s.useStore.getState().pending[`sessions:${SID}:title`];

    it("a stale server push does not put the old value back on the host while the follower's write is in flight", async () => {
      const { H, F } = pair();
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, "follower");
      await tick();
      expect(title(H)).toBe("follower");
      expect(lockOn(H)).toMatchObject({ value: "follower" });
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      expect(title(H)).toBe("follower");
    });

    it("F45b: a follower's delete of a row showing the host's relayed unconfirmed value, both refused: the row comes back with the server's value", async () => {
      const { H, F, fails, hostFails } = pair({ hostRefuses: true });
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (H.useStore.getState() as any).rename(SID, "host");
      await tick();
      expect(title(F)).toBe("host");
      (F.useStore.getState() as any).removeRow(SID);
      await tick();
      expect(rows(F)[SID]).toBeUndefined();
      const refuse = () => new Error("Uncaught Error: refused");
      hostFails[0]!(refuse());
      await tick();
      fails[0]!(refuse());
      await tick(30);
      expect(title(F)).toBe("s");
    });

    it("F46: a follower promoted after the host died with an unconfirmed write of its own shows the server's value, not the dead write", async () => {
      const { H, F } = pair({ hostRefuses: true });
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (H.useStore.getState() as any).rename(SID, "host");
      await tick();
      expect(title(F)).toBe("host");
      // The host dies with its write unanswered and nowhere on disk; the follower takes the host role.
      const hub2 = createHub();
      const host2 = createReplicationHost({
        hostId: "f", channel: hub2.channel(), getState: () => F.useStore.getState(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
        applyUpdates: (u) => (F.useStore.getState() as any)._applyReplication(u),
      });
      await tick();
      expect(title(F)).toBe("s");
      host2.stop();
    });

    it("soak 876: a follower promoted after the host's own write was acknowledged keeps that write, not the base the host relayed with it", async () => {
      // The host's send waits for the test to answer it.
      const hostAnswers: Array<(v: any) => void> = [];
      const { H, F } = pair({ hostDispatch: () => new Promise((res) => { hostAnswers.push(res); }) });
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (H.useStore.getState() as any).rename(SID, "host");
      await tick();
      // Relayed held: the host's own unconfirmed write over the server's "s".
      expect(title(F)).toBe("host");
      // The server stores it; no row changes on the host.
      hostAnswers[0]!({ versions: { sessions: { [SID]: 2 } } });
      await tick();
      // The host dies with its write stored; the follower takes the host role (F46).
      const hub2 = createHub();
      const host2 = createReplicationHost({
        hostId: "f", channel: hub2.channel(), getState: () => F.useStore.getState(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
        applyUpdates: (u) => (F.useStore.getState() as any)._applyReplication(u),
      });
      await tick();
      expect(title(F)).toBe("host");
      host2.stop();
    });

    it("F45: a follower's write over the host's relayed unconfirmed value, both refused: the follower's cell goes back to the server's value", async () => {
      const { H, F, fails, hostFails } = pair({ hostRefuses: true });
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (H.useStore.getState() as any).rename(SID, "host");
      await tick();
      expect(title(F)).toBe("host");
      expect(lockOn(F)).toBeUndefined();
      (F.useStore.getState() as any).rename(SID, "follower");
      await tick();
      const refuse = () => new Error("Uncaught Error: refused");
      hostFails[0]!(refuse());
      await tick();
      fails[0]!(refuse());
      await tick(30);
      expect(lockOn(F)).toBeUndefined();
      expect(title(F)).toBe("s");
      expect(title(H)).toBe("s");
    });

    for (const order of ["host refused first", "follower refused first"] as const) {
      it(`F42: the host's own write over a follower's mirror, both refused (${order}): the row goes back to the server's value`, async () => {
        const { H, F, fails, hostFails } = pair({ hostRefuses: true });
        (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
        await tick();
        (F.useStore.getState() as any).rename(SID, "follower");
        await tick();
        expect(lockOn(H)).toMatchObject({ value: "follower", mirror: true });
        (H.useStore.getState() as any).rename(SID, "host");
        await tick();
        expect(lockOn(H)).toMatchObject({ value: "host" });
        const refuse = () => new Error("Uncaught Error: refused");
        if (order === "host refused first") { hostFails[0]!(refuse()); await tick(); fails[0]!(refuse()); }
        else { fails[0]!(refuse()); await tick(); hostFails[0]!(refuse()); }
        await tick(30);
        expect(lockOn(H)).toBeUndefined();
        expect(title(H)).toBe("s");
      });
    }

    it("the follower's acknowledgement lands the host's mirror, which then yields to the server", async () => {
      const { H, F, answers } = pair();
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, "follower");
      await tick();
      answers[0]!({ versions: { sessions: { [SID]: 2 } } });
      await tick();
      expect(lockOn(H)).toMatchObject({ landed: true, landedAt: 2 });
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      expect(title(H)).toBe("follower");
      (H.useStore.getState() as any).feed([{ _id: SID, title: "other", updated_at: 3 }]);
      expect(title(H)).toBe("other");
      expect(lockOn(H)).toBeUndefined();
    });

    it("tester F21: a refused create takes the row and the host's mirror of a follower's edit with it", async () => {
      const { H, F, fails, hostFails } = pair({ hostRefuses: true });
      const NEW = "n".repeat(32);
      (H.useStore.getState() as any).createRow(NEW);
      await tick();
      (F.useStore.getState() as any).rename(NEW, "follower");
      await tick();
      expect((H.useStore.getState() as any).pending[`sessions:${NEW}:title`]).toMatchObject({ mirror: true });
      // The server refuses the create first, then the follower's edit of the row.
      hostFails[0]!(new Error("Uncaught Error: not yours"));
      await tick();
      fails[0]!(new Error("Uncaught Error: not yours"));
      await tick();
      const hs = H.useStore.getState() as any;
      expect(hs.sessions[NEW]).toBeUndefined();
      expect(Object.keys(hs.pending).filter((k) => k.includes(NEW))).toEqual([]);
      // A complete answer without the row keeps it gone.
      hs.feedAll([{ _id: SID, title: "s", updated_at: 1 }]);
      expect((H.useStore.getState() as any).sessions[NEW]).toBeUndefined();
    });

    // F20b, F25: a complete answer can be older than the follower's write
    // (the server took the write after answering), so a row it lacks keeps
    // while the host mirrors a write still unanswered; once the follower's
    // write is acknowledged or refused, the next complete answer takes the
    // row and the mirror.
    for (const outcome of ["ack", "refusal"] as const) it(`tester F20b, F25: a complete answer without the row keeps it under an unanswered mirror, and takes it after the ${outcome}`, async () => {
      const { H, F, answers, fails } = pair();
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, "follower");
      await tick();
      expect(lockOn(H)).toMatchObject({ value: "follower", mirror: true });
      (H.useStore.getState() as any).feedScope([]);
      expect(title(H)).toBe("follower");
      expect(lockOn(H)).toMatchObject({ value: "follower", mirror: true });
      if (outcome === "ack") answers[0]!({ versions: { sessions: { [SID]: 2 } } });
      else fails[0]!(new Error("Uncaught Error: not found"));
      await tick();
      (H.useStore.getState() as any).feedScope([]);
      expect(title(H)).toBeUndefined();
      expect(lockOn(H)).toBeUndefined();
    });

    // F25: a refused follower write's rollback names the cells it rolls back;
    // the value there is the follower's fallback, not a write, so it never
    // counts as a newer writer of the cell. It did: the host's own later
    // write, retrying after a timeout, was trimmed of the cell and the
    // server kept the old value.
    // F26 (seed 732): a stale answer dropped, on the host, a row the follower
    // had just created. The follower's edit of it then found no row there and
    // was discarded, so no other window showed it, and a later same-value
    // edit elsewhere sent nothing while the follower's parked edit replayed.
    it("tester F26: a follower's edit of a row the host does not hold is kept, and lands when the row comes back", async () => {
      const { H, F } = pair();
      await tick();
      // The follower holds the row (its create, say); the host's answer dropped it.
      (F.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, "follower");
      await tick();
      expect(title(H)).toBeUndefined();
      expect(lockOn(H)).toMatchObject({ value: "follower", mirror: true });
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      expect(title(H)).toBe("follower");
    });

    // F26 (seed 748): a refused edit's rollback named a cell of a row the
    // follower does not hold; the patch walk read that as a removal, and the
    // host deleted the row and placed the removal over newer writes.
    it("tester F26: a refusal rollback for rows the follower does not hold removes nothing on the host", async () => {
      const { H, F, fails } = pair();
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, "follower");
      await tick();
      // The follower no longer holds the row when the refusal comes (a
      // replicated removal it applied as a sync, not a write of its own).
      (F.useStore.getState() as any)._applyReplication([{ key: "sessions", removes: [SID] }]);
      await tick();
      fails[0]!(new Error("Uncaught Error: not yours"));
      await tick(20);
      // The row stays, and the mirror on the refused value goes, so the
      // server's next answer shows what it holds.
      expect(title(H)).toBeDefined();
      expect(lockOn(H)).toBeUndefined();
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 2 }]);
      expect(title(H)).toBe("s");
    });

    // F29: after a host swap the follower resyncs from the new host's
    // snapshot, which carries the host's mirror of the follower's own
    // unconfirmed write. Taken as the server's echo, it retired the
    // follower's lock (or was kept as what the server said), so the refusal
    // that followed rolled back to the refused value and the cell kept it.
    it("tester F29: a host snapshot carrying the follower's own unconfirmed value neither retires its lock nor stands in for the server", async () => {
      const { H, F, fails } = pair();
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, "follower");
      await tick();
      // A new host's snapshot, as the follower runtime applies it.
      const snap = [{ key: "sessions", upserts: [{ _id: SID, title: "follower", updated_at: 1 }] }];
      (F.useStore.getState() as any)._noteSnapshotRows(snap);
      (F.useStore.getState() as any)._applyReplication(snap);
      await tick();
      expect(lockOn(F)).toMatchObject({ value: "follower" });
      expect(lockOn(F)?.seen).toBeUndefined();
      fails[0]!(new Error("Uncaught Error: not yours"));
      await tick(20);
      expect(title(F)).toBe("s");
      expect(title(H)).toBe("s");
      expect(lockOn(H)).toBeUndefined();
    });

    // F32: the echo of an OLDER write with the same value retired the host's
    // mirror of a follower's unanswered write; a later equal edit elsewhere
    // then sent nothing and the follower's write landed last.
    it("tester F32: an equal value never retires the host's mirror; the follower's acknowledgement does", async () => {
      const { H, F, answers } = pair();
      (H.useStore.getState() as any).feed([{ _id: SID, title: "follower", updated_at: 1 }]);
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 2 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, "follower");
      await tick();
      expect(lockOn(H)).toMatchObject({ value: "follower", mirror: true });
      // A push of the row from before the follower's write reached the
      // server, which happens to hold the same value.
      (H.useStore.getState() as any).feed([{ _id: SID, title: "follower", updated_at: 3 }]);
      expect(lockOn(H)).toMatchObject({ value: "follower", mirror: true });
      // A newer write elsewhere: the mirror keeps the follower's value shown.
      (H.useStore.getState() as any).feed([{ _id: SID, title: "other", updated_at: 4 }]);
      expect(title(H)).toBe("follower");
      answers[0]!({ versions: { sessions: { [SID]: 5 } } });
      await tick();
      expect(lockOn(H)).toMatchObject({ landed: true });
      (H.useStore.getState() as any).feed([{ _id: SID, title: "follower", updated_at: 5 }]);
      expect(lockOn(H)).toBeUndefined();
    });

    // F29b: a follower's removal of the row released the host's own
    // unanswered lock on one of its fields as a guessed settlement. The row
    // stayed on disk with the host's value and no lock, and when the host
    // died and both writes were refused, nothing rolled the value back.
    it("tester F29b: a peer's removal of the row does not settle this window's unanswered field lock", async () => {
      const { H, F } = pair({ hostRefuses: true });
      const hostOutbox = new Map<string, any>();
      (H.useStore.getState() as any)._setOutbox(async (e: any) => { hostOutbox.set(e.id, e); }, async (id: string) => { hostOutbox.delete(id); }, async () => [...hostOutbox.values()], mapUpdate(hostOutbox));
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (H.useStore.getState() as any).rename(SID, "k1");
      await tick();
      expect(lockOn(H)).toMatchObject({ value: "k1" });
      (F.useStore.getState() as any).removeRow(SID);
      await tick(20);
      // Neither released nor landed on a guess: only this write's answer settles it.
      expect(lockOn(H)).toMatchObject({ value: "k1" });
      expect(lockOn(H)?.landed).toBeUndefined();
    });

    it("tester F25: a follower's refusal rollback does not trim the host's newer write of the cell", async () => {
      const sent: any[] = [];
      let calls = 0;
      const { H, F, fails, hub } = pair({
        hostRetryDelays: [30],
        hostDispatch: (_action: string, _args: any, grouped: any) => {
          sent.push(grouped);
          return calls++ === 0 ? Promise.reject(new Error("Your request timed out")) : Promise.resolve({});
        },
      });
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, "follower");
      await tick();
      // The follower has not seen the host's write when its own is refused
      // (the broadcast is still on its way), so its rollback names the cell.
      hub.dropNextBroadcast();
      (H.useStore.getState() as any).rename(SID, "host");
      await tick();
      fails[0]!(new Error("Uncaught Error: not yours"));
      await tick(60);
      expect(sent.length).toBe(2);
      expect(sent[1]?.sessions?.[SID]?.title).toBe("host");
      expect(title(H)).toBe("host");
    });

    it("a refused follower write releases the host's mirror and puts the server's value back", async () => {
      const { H, F, fails } = pair();
      (H.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, "follower");
      await tick();
      fails[0]!(new Error("Uncaught Error: not yours"));
      await tick();
      expect(title(F)).toBe("s");
      expect(lockOn(H)).toBeUndefined();
      expect(title(H)).toBe("s");
    });

    // F35: the host relays a server push merged with its mirror of the
    // follower's unanswered write. The follower took that value as the
    // server's echo and retired its lock, so the refusal that followed had
    // nothing to roll back: the cell kept the refused value everywhere.
    it("tester F35: a host relay of its mirror is not the server's echo; the refusal still rolls the cell back", async () => {
      const { H, F, fails } = pair();
      (H.useStore.getState() as any).feed([{ _id: SID, title: "c", updated_at: 1 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, "z");
      await tick();
      expect(lockOn(H)).toMatchObject({ value: "z", mirror: true });
      // The server's push of the row (its value, a newer version), shown on the host under the mirror.
      (H.useStore.getState() as any).feed([{ _id: SID, title: "c", updated_at: 2 }]);
      await tick();
      expect(lockOn(F)).toMatchObject({ value: "z" });
      fails[0]!(new Error("Uncaught Error: not yours"));
      await tick(20);
      expect(title(F)).toBe("c");
      expect(title(H)).toBe("c");
      expect(lockOn(H)).toBeUndefined();
    });

    it("tester F35: a refused clear of a field the server never held leaves the field absent, not null", async () => {
      const { H, F, fails } = pair();
      (H.useStore.getState() as any).feed([{ _id: SID, updated_at: 1 }]);
      await tick();
      (F.useStore.getState() as any).rename(SID, null);
      await tick();
      (H.useStore.getState() as any).feed([{ _id: SID, updated_at: 2 }]);
      await tick();
      expect(lockOn(F)).toMatchObject({ value: null });
      fails[0]!(new Error("Uncaught Error: not yours"));
      await tick(20);
      expect("title" in F.useStore.getState().sessions[SID]).toBe(false);
      expect("title" in H.useStore.getState().sessions[SID]).toBe(false);
    });

    // F35, row a of seed 103235: a new host's snapshot carried its mirror of
    // the follower's write while the follower's lock was behind an older
    // send of the cell, which F29's hold passed over. The follower kept the
    // host's value as what the server said, and its refusal restored it.
    it("tester F35: a host snapshot's held cell is never recorded on a lock held behind an older send", async () => {
      const { H, F } = pair();
      const st = () => F.useStore.getState() as any;
      (H.useStore.getState() as any).feed([{ _id: SID, title: "c", updated_at: 1 }]);
      await tick();
      st().rename(SID, "k2");
      st().rename(SID, "z");
      await tick();
      expect(lockOn(F)).toMatchObject({ value: "z", behind: true });
      const snap = [{ key: "sessions", upserts: [{ _id: SID, title: "z", updated_at: 1 }], held: { [SID]: ["title"] } }];
      st()._noteSnapshotRows(snap);
      st()._applyReplication(snap);
      await tick();
      expect(lockOn(F)).toMatchObject({ value: "z", behind: true });
      expect(lockOn(F)?.seen).toBeUndefined();
    });

    // F35 (sweep seed 15): a peer's write carries the fields it did not
    // write as that window showed them. A lock behind an older send was
    // passed over by the hold and recorded that value as the server's.
    it("tester F35: a field a peer did not write is never recorded on a lock held behind an older send", async () => {
      const { H, F } = pair();
      const st = () => F.useStore.getState() as any;
      (H.useStore.getState() as any).feed([{ _id: SID, title: "c", updated_at: 1 }]);
      await tick();
      st().rename(SID, "k2");
      st().rename(SID, "z");
      await tick();
      expect(lockOn(F)).toMatchObject({ value: "z", behind: true });
      const peer = [{ key: "sessions", upserts: [{ _id: SID, title: "k1", flag: true, updated_at: 1 }], wrote: { [SID]: ["flag"] }, ts: 99 }];
      st()._notePeerWrite(peer, false);
      st()._applyReplication(peer);
      await tick();
      expect(lockOn(F)).toMatchObject({ value: "z", behind: true });
      expect(lockOn(F)?.seen).toBeUndefined();
    });

    // F35 (sweep seed 156): another window's refused write comes back as a
    // rollback carrying whole rows; an equal value on a field of this
    // window's unanswered write retired its lock.
    it("tester F35: a rollback relay neither retires nor records on this window's locks", async () => {
      const { H, F } = pair();
      const st = () => F.useStore.getState() as any;
      (H.useStore.getState() as any).feed([{ _id: SID, title: "c", updated_at: 1 }]);
      await tick();
      st().rename(SID, "mine");
      await tick();
      const rollback = [{ key: "sessions", upserts: [{ _id: SID, title: "mine", updated_at: 1 }], wrote: { [SID]: ["flag"] }, rollback: true as const }];
      st()._notePeerWrite(rollback, false);
      st()._applyReplication(rollback);
      await tick();
      expect(lockOn(F)).toMatchObject({ value: "mine" });
      expect(lockOn(F)?.seen).toBeUndefined();
    });

    // F35 (sweep seed 148): the host's rollback of its own refused write went
    // out as a plain sync, and a follower took the restored value as the server's.
    it("tester F35: the host's rollback of its own refused write goes out marked as a rollback", async () => {
      const { H, hostFails, hub } = pair({ hostRefuses: true });
      const posted: ReplicationMessage[] = [];
      hub.channel().onMessage((m) => posted.push(m));
      (H.useStore.getState() as any).feed([{ _id: SID, title: "c", updated_at: 1 }]);
      await tick();
      (H.useStore.getState() as any).rename(SID, "host");
      await tick();
      hostFails[0]!(new Error("Uncaught Error: refused"));
      await tick(20);
      expect(title(H)).toBe("c");
      const back = posted.filter((m): m is Extract<ReplicationMessage, { type: "update" }> => m.type === "update")
        .flatMap((m) => m.updates).filter((u) => u.upserts?.some((r: any) => r._id === SID)).at(-1);
      expect(back?.upserts?.find((r: any) => r._id === SID)?.title).toBe("c");
      expect(back?.rollback).toBe(true);
    });

    // F35 (store sim hostSwapPendingMirror-promoteOther, seed 27477): the new
    // host relayed this window's own write held, so the lock kept its record
    // from before the write, and an acknowledgement's restore put that back.
    it("tester F35: a held cell showing this window's own value is its echo: the record from before the write goes", async () => {
      const { H, F } = pair();
      const st = () => F.useStore.getState() as any;
      (H.useStore.getState() as any).feed([{ _id: SID, title: "c", updated_at: 1 }]);
      await tick();
      st().rename(SID, "mine");
      await tick();
      // A server push the lock hid before the host had this window's write.
      st()._applyReplication([{ key: "sessions", upserts: [{ _id: SID, title: "c", updated_at: 1 }] }]);
      expect(lockOn(F)?.seen).toEqual(["c"]);
      const echo = [{ key: "sessions", upserts: [{ _id: SID, title: "mine", updated_at: 1 }], held: { [SID]: ["title"] } }];
      st()._noteHeldRows(echo);
      st()._applyReplication(echo);
      await tick();
      expect(lockOn(F)).toMatchObject({ value: "mine" });
      expect(lockOn(F)?.seen).toBeUndefined();
    });

    // F37 (soak seed 129084): this window's acknowledged write waited for the
    // cursor under its lock; another window's newer write of the cell came
    // in, but the lock kept this window's value on screen, so the user's edit
    // back to it changed nothing, sent nothing, and the other value landed last.
    for (const [peerTs, yields] of [[400, true], [300, true], [200, false]] as const) it(`tester F37: an acknowledged lock ${yields ? "gives way to a newer" : "holds against an older"} peer write of its cell (peer stamp ${peerTs}, lock 300)`, async () => {
      const { H, F } = pair();
      const st = () => F.useStore.getState() as any;
      (H.useStore.getState() as any).feed([{ _id: SID, title: "c", updated_at: 1 }]);
      await tick();
      F.useStore.setState({ pending: { [`sessions:${SID}:title`]: { type: "field", value: "mine", ts: 300, lock: "own.1", ack: [{ s: "log", p: 5 }] } }, sessions: { [SID]: { _id: SID, title: "mine", updated_at: 1 } } } as any);
      const peer = [{ key: "sessions", upserts: [{ _id: SID, title: "peer", updated_at: 1 }], wrote: { [SID]: ["title"] }, ts: peerTs, held: { [SID]: ["title"] } }];
      st()._notePeerWrite(peer, false);
      st()._applyReplication(peer);
      await tick();
      if (yields) {
        expect(lockOn(F)).toBeUndefined();
        expect(title(F)).toBe("peer");
      } else {
        expect(lockOn(F)).toMatchObject({ value: "mine" });
        expect(title(F)).toBe("mine");
      }
    });

    // Mixed versions: a follower on an older build sends its edited fields with
    // no lock ids. A mirror under a fresh id could never be matched by that
    // follower's acknowledgement (which names its own ids, or none), and held
    // its value over the server's until a reload.
    // A peer writing the very value an acknowledged lock holds is nothing newer
    // to show: the lock keeps its acknowledgement (codecast's sync-log retire).
    it("tester F37: an acknowledged lock keeps its acknowledgement when a newer peer write carries its own value", async () => {
      const { H, F } = pair();
      const st = () => F.useStore.getState() as any;
      (H.useStore.getState() as any).feed([{ _id: SID, title: "c", updated_at: 1 }]);
      await tick();
      F.useStore.setState({ pending: { [`sessions:${SID}:title`]: { type: "field", value: "mine", ts: 300, lock: "own.1", ack: [{ s: "log", p: 5 }] } }, sessions: { [SID]: { _id: SID, title: "mine", updated_at: 1 } } } as any);
      // The host shows the peer's write under its own lock, unconfirmed (held).
      const peer = [{ key: "sessions", upserts: [{ _id: SID, title: "mine", updated_at: 1 }], wrote: { [SID]: ["title"] }, ts: 400, held: { [SID]: ["title"] } }];
      st()._notePeerWrite(peer, false);
      st()._applyReplication(peer);
      await tick();
      expect(lockOn(F)).toMatchObject({ value: "mine", ack: [{ s: "log", p: 5 }] });
    });

    // F37b (f36-112932): two followers' writes of one cell with the same stamp,
    // made without seeing each other. The host kept the first's mirror and
    // dropped the second as stale, so it and every joiner showed the older one.
    it("tester F37b: a second follower's write with the same stamp replaces the first's mirror", async () => {
      const { H } = pair();
      const hs = () => H.useStore.getState() as any;
      hs().feed([{ _id: SID, title: "s", updated_at: 1 }]);
      hs()._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "first" } }, locks: { [SID]: { title: "a.1" } }, ts: 310 });
      hs()._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "second" } }, locks: { [SID]: { title: "b.1" } }, ts: 310 });
      expect(title(H)).toBe("second");
      expect(lockOn(H)).toMatchObject({ value: "second", lock: "b.1", mirror: true });
    });

    it("a mut from a follower that names no lock ids is mirrored without one; one that names it keeps it", async () => {
      const { H } = pair();
      const hs = () => H.useStore.getState() as any;
      hs().feed([{ _id: SID, title: "s", updated_at: 1 }]);
      hs()._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "old build" } }, ts: 5 });
      expect(lockOn(H)).toMatchObject({ value: "old build", mirror: true });
      expect(lockOn(H)?.lock).toBeUndefined();
      hs()._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "new build" } }, locks: { [SID]: { title: "f.7" } }, ts: 6 });
      expect(lockOn(H)).toMatchObject({ value: "new build", mirror: true, lock: "f.7" });
    });

    it("tester F35: a held cell in a host relay does not make a landed lock yield", async () => {
      const { H, F, answers } = pair();
      const st = () => F.useStore.getState() as any;
      (H.useStore.getState() as any).feed([{ _id: SID, title: "c", updated_at: 1 }]);
      await tick();
      st().rename(SID, "mine");
      await tick();
      answers[0]!({ versions: { sessions: { [SID]: 2 } } });
      await tick();
      expect(lockOn(F)).toMatchObject({ landed: true, landedAt: 2 });
      // A newer row whose title is another window's unconfirmed write.
      const relay = [{ key: "sessions", upserts: [{ _id: SID, title: "theirs", updated_at: 3 }], held: { [SID]: ["title"] } }];
      st()._noteHeldRows?.(relay);
      st()._applyReplication(relay);
      await tick();
      expect(title(F)).toBe("mine");
      expect(lockOn(F)).toMatchObject({ value: "mine", landed: true, landedAt: 2 });
      expect(lockOn(F)?.seen).toBeUndefined();
      // The server's own row (not held) settles it.
      st()._applyReplication([{ key: "sessions", upserts: [{ _id: SID, title: "theirs", updated_at: 3 }] }]);
      expect(lockOn(F)).toBeUndefined();
      expect(title(F)).toBe("theirs");
    });
  });

  it("tester F36: the host's edit of a follower's row that reached the server first is refused once, never sent again", async () => {
    const cfg: PlatformConfig = {
      ...CONFIG,
      registry: { ...CONFIG.registry, sessions: { ...CONFIG.registry.sessions, dispatchTable: { table: "sessions", kind: "collection" } } },
    };
    const SID = "r".repeat(32);
    const server: Record<string, any> = {};
    let edits = 0;
    const apply = (action: string, patches: any, args: any[]) => {
      if (action === "createRow") { server[args[0]] = { title: "new" }; return; }
      edits++;
      for (const id of Object.keys(patches?.sessions ?? {})) if (!server[id]) throw new Error("Uncaught Error: not found");
      for (const [id, f] of Object.entries(patches?.sessions ?? {})) server[id] = { ...server[id], ...(f as any) };
    };
    const hub = createHub();
    const withOutbox = (st: () => any) => {
      const outbox = new Map<string, any>();
      st()._setOutbox(async (e: any) => { outbox.set(e.id, structuredClone(e)); }, async (id: string) => { outbox.delete(id); }, async () => [...outbox.values()].map((e) => structuredClone(e)), mapUpdate(outbox));
      return outbox;
    };
    const H = makeStore(cfg, { retryDelays: [], lockManager: null });
    const hs = () => H.useStore.getState() as any;
    withOutbox(hs);
    const host = createReplicationHost({
      hostId: "h", channel: hub.channel(), getState: () => H.useStore.getState(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
      applyUpdates: (u) => hs()._applyReplication(u),
      onPeerWrite: (u) => hs()._notePeerWrite(u, true),
    });
    hs()._setIDBWrite((p: any[], st: any, meta: any) => host.tee(p, st, meta));
    hs()._setDispatch(async (a: string, args: any[], patches: any) => { apply(a, patches, args); return {}; });
    const F = makeStore(cfg, { retryDelays: [30], lockManager: null });
    const fs = () => F.useStore.getState() as any;
    withOutbox(fs);
    const follower = createReplicationFollower({
      selfId: "w1", channel: hub.channel(), replicatedKeys: REPLICATED, isCollectionKey: isCollection,
      applyUpdates: (u) => fs()._applyReplication(u),
      getState: () => F.useStore.getState(), helloRetryMs: 5,
      onOwnEcho: (u) => fs()._noteOwnEcho(u),
      onPeerWrite: (u) => fs()._notePeerWrite(u, false),
    });
    fs()._setActionTee((n: string, p: any[], st: any, meta: any) => follower.mutTee(n, p, st, meta));
    let failCreate = true;
    fs()._setDispatch(async (a: string, args: any[], patches: any) => {
      if (a === "createRow" && failCreate) { failCreate = false; throw new Error("network down"); }
      apply(a, patches, args);
      return {};
    });
    await new Promise((r) => setTimeout(r, 10));
    fs().createRow(SID);
    await new Promise((r) => setTimeout(r, 5));
    hs().rename(SID, "host edit");
    await new Promise((r) => setTimeout(r, 120));
    expect(edits).toBe(1);
    expect(server[SID]).toEqual({ title: "new" });
    expect(hs().sessions[SID]?.title).toBe("new");
  });
});

describe("the host's mirror of a follower's field", () => {
  const SID = "m".repeat(32);
  const key = `sessions:${SID}:title`;
  const seeded = (cfg: PlatformConfig = CONFIG) => {
    const S = makeStore(cfg, { retryDelays: [], lockManager: null });
    (S.useStore.getState() as any).feed([{ _id: SID, title: "s", updated_at: 1 }]);
    return S.useStore;
  };

  it("keeps what the app recorded on a lock already holding the value", () => {
    const store = seeded();
    store.setState((s: any) => ({ sessions: { ...s.sessions, [SID]: { ...s.sessions[SID], title: "f" } }, pending: { [key]: { type: "field", value: "f", ts: 5, ack: [{ s: "scope", p: 3 }] } } }));
    (store.getState() as any)._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "f" } }, locks: { [SID]: { title: "L1" } }, ts: 9 });
    expect((store.getState() as any).pending[key]).toEqual({ type: "field", value: "f", ts: 9, lock: "L1", mirror: true, ack: [{ s: "scope", p: 3 }], base: "f" });
  });

  it("lands only what the app accepts", () => {
    const seen: any[] = [];
    const store = seeded({ ...CONFIG, acceptReplicatedField: (c) => (seen.push(c), c.value !== "stale") });
    (store.getState() as any)._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "stale" } }, ts: 9 });
    expect((store.getState() as any).sessions[SID].title).toBe("s");
    expect((store.getState() as any).pending[key]).toBeUndefined();
    expect(seen[0]).toMatchObject({ key: "sessions", id: SID, field: "title", value: "stale", ts: 9, held: undefined });
    (store.getState() as any)._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "fresh" } }, ts: 10 });
    expect((store.getState() as any).sessions[SID].title).toBe("fresh");
  });

  // A field the follower's action holds no lock on (a read mark the server
  // stamps): a mirror would wait for an acknowledgement that never comes and
  // hold the value over every later push.
  it("plants no mirror on a field no action locks, drops a lock held there, and a later push lands", () => {
    const store = seeded({ ...CONFIG, replicatedFieldLocks: (_k, f) => f !== "title" });
    (store.getState() as any)._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "read-1" } }, locks: { [SID]: { title: "L1" } }, ts: 9 });
    expect((store.getState() as any).sessions[SID].title).toBe("read-1");
    expect((store.getState() as any).pending?.[key]).toBeUndefined();
    store.setState((s: any) => ({ pending: { ...s.pending, [key]: { type: "field", value: "read-1", ts: 8 } } }));
    (store.getState() as any)._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "read-2" } }, locks: { [SID]: { title: "L2" } }, ts: 10 });
    expect((store.getState() as any).sessions[SID].title).toBe("read-2");
    expect((store.getState() as any).pending?.[key]).toBeUndefined();
    (store.getState() as any).feed([{ _id: SID, title: "read-3", updated_at: 2 }]);
    expect((store.getState() as any).sessions[SID].title).toBe("read-3");
    expect((store.getState() as any).pending?.[key]).toBeUndefined();
  });

  it("keeps a newer lock of this window's own on a field no action locks", () => {
    const store = seeded({ ...CONFIG, replicatedFieldLocks: (_k, f) => f !== "title" });
    store.setState((s: any) => ({ sessions: { ...s.sessions, [SID]: { ...s.sessions[SID], title: "mine" } }, pending: { [key]: { type: "field", value: "mine", ts: 20 } } }));
    (store.getState() as any)._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "older" } }, ts: 9 });
    expect((store.getState() as any).sessions[SID].title).toBe("mine");
    expect((store.getState() as any).pending[key]).toMatchObject({ value: "mine", ts: 20 });
  });

  it("still mirrors a field an action locks when the app names which fields lock", () => {
    const store = seeded({ ...CONFIG, replicatedFieldLocks: () => true });
    (store.getState() as any)._applyReplicatedFields({ key: "sessions", fields: { [SID]: { title: "f" } }, locks: { [SID]: { title: "L1" } }, ts: 9 });
    expect((store.getState() as any).pending[key]).toMatchObject({ type: "field", value: "f", lock: "L1", mirror: true });
  });
});

describe("tester F26: a refused write's rollback mut", () => {
  const SID = "k".repeat(32);
  const refused = [{ key: `sessions:${SID}:title`, storeKey: "sessions", recordId: SID, field: "title", value: "follower", lock: "L1" }] as any;
  const patches = [{ op: "replace" as const, path: ["sessions", SID, "title"], value: "s" }];
  it("is marked, and releases the refused value where the row is held", () => {
    const out = buildMutUpdates(patches, { sessions: { [SID]: { _id: SID, title: "s" } } }, (k) => k === "sessions", (k) => k === "sessions", { refused });
    expect(out).toEqual([{ key: "sessions", fields: { [SID]: { title: "s" } }, release: { [SID]: { title: "follower" } }, rollback: true }]);
  });
  it("never removes a row the follower does not hold", () => {
    const out = buildMutUpdates([{ ...patches[0]!, value: undefined }], { sessions: {} }, (k) => k === "sessions", (k) => k === "sessions", { refused });
    expect(out.some((u) => u.removes?.length)).toBe(false);
  });
});

describe("tester F30: a lock whose write has not gone out is never retired by an echo", () => {
  // A write queued while dispatch was unwired (offline) had its lock retired
  // by the server's echo of an OLDER write with the same value; the user's
  // next equal write then sent nothing, and the queued write landed last.
  const SID = "k".repeat(32);
  const cfg: PlatformConfig = {
    ...CONFIG,
    registry: { ...CONFIG.registry, sessions: { ...CONFIG.registry.sessions, dispatchTable: { table: "sessions", kind: "collection" } } },
  };
  it("the echo of an older equal value leaves the queued write's lock, and the write goes out when dispatch is wired", async () => {
    const S = makeStore(cfg, { retryDelays: [], lockManager: null });
    const st = () => S.useStore.getState() as any;
    const outbox = new Map<string, any>();
    st()._setOutbox(async (e: any) => { outbox.set(e.id, e); }, async (id: string) => { outbox.delete(id); }, async () => [...outbox.values()], mapUpdate(outbox));
    st().feed([{ _id: SID, title: "s", updated_at: 1 }]);
    st().rename(SID, "v");
    await tick();
    // An older write of the same value reaches the server and is echoed.
    st().feed([{ _id: SID, title: "v", updated_at: 2 }]);
    expect(st().pending[`sessions:${SID}:title`]).toMatchObject({ value: "v" });
    // A later write elsewhere: the queued write still shows over it.
    st().feed([{ _id: SID, title: "w", updated_at: 3 }]);
    expect(st().sessions[SID].title).toBe("v");
    const sent: any[] = [];
    st()._setDispatch(async (_a: string, _args: any, grouped: any) => { sent.push(grouped); return {}; });
    await new Promise((r) => setTimeout(r, 20));
    expect(sent.some((g) => g?.sessions?.[SID]?.title === "v")).toBe(true);
  });
});


describe("tester F35: a lock records an absent field as absent, through JSON", () => {
  const cfg: PlatformConfig = {
    ...CONFIG,
    registry: { ...CONFIG.registry, sessions: { ...CONFIG.registry.sessions, dispatchTable: { table: "sessions", kind: "collection" } } },
  };
  const SID = "q".repeat(32);
  const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

  it("lockSaw keeps absent distinct from null, and the record survives a JSON round trip", () => {
    const entry = { type: "field", value: "x" } as any;
    const absent = JSON.parse(JSON.stringify(lockSaw(entry, undefined)));
    const nulled = JSON.parse(JSON.stringify(lockSaw(entry, null)));
    expect(seenValue(absent.seen[0])).toBeUndefined();
    expect(seenValue(nulled.seen[0])).toBeNull();
  });

  it("a refused write whose lock saw the field absent, persisted and loaded back, deletes the field", async () => {
    const S = makeStore(cfg, { retryDelays: [], lockManager: null });
    const st = () => S.useStore.getState() as any;
    const fails: Array<(e: any) => void> = [];
    st()._setDispatch(() => new Promise((_res, rej) => { fails.push(rej); }));
    st().feed([{ _id: SID, updated_at: 1 }]);
    st().rename(SID, "x");
    await tick();
    // The server's push: the field still absent, under the lock.
    st().feed([{ _id: SID, updated_at: 2 }]);
    expect(st().sessions[SID].title).toBe("x");
    // Locks go to disk and come back as JSON.
    S.useStore.setState({ pending: JSON.parse(JSON.stringify(st().pending)) } as any);
    fails[0]!(new Error("Uncaught Error: refused"));
    await tick(20);
    expect("title" in st().sessions[SID]).toBe(false);
    expect(st().pending[`sessions:${SID}:title`]).toBeUndefined();
  });

  it("a host names a cell held only while the server was not seen holding the value shown", () => {
    const state = {
      // f shows the server's value over its lock (an app's applier wrote it).
      sessions: { a: { _id: "a", title: "z" }, f: { _id: "f", title: "server" } },
      pending: {
        "sessions:a:title": { type: "field", value: "z", mirror: true },
        "sessions:b:title": { type: "field", value: "z", mirror: true, seen: ["c", "z"] },
        "sessions:c:title": { type: "field", value: "z", landed: true },
        "sessions:d:note": { type: "field", value: null, seen: [SEEN_ABSENT] },
        "sessions:e:title": { type: "field", value: "z", ack: [{ s: "user:u", p: 3 }] },
        "sessions:f:title": { type: "field", value: "z" },
      },
    };
    expect(heldCells(state, "sessions")).toEqual({ a: ["title"], d: ["note"] });
    expect(heldCells(state, "sessions", new Set(["b", "c"]))).toBeUndefined();
  });
});
