// RC34 departed-owner mirrors (soak 100584): a host mirrors a follower's unconfirmed write under the follower's
// outbox owner (origin). When that window is gone (it said goodbye, or its owner lock is no longer held) and no
// outbox row carries the write, nothing can send it any more: the mirror goes and the cell takes the server's value
// (the newest the mirror saw, else the one it was planted over) in the host and in every follower. A write an outbox
// row still carries keeps its mirror until a window adopts the row and sends it.
import { describe, expect, it } from "bun:test";
import * as mw from "./middleware";
import { action, sync } from "./middleware";
import { createLocalFirstStore } from "./store";
import { createReplicationFollower, createReplicationHost, type ReplicationChannel } from "./replicationRuntime";
import type { ReplicationMessage } from "./replication";
import type { OutboxEntry, PlatformConfig } from "./types";

const SID = "d".repeat(32);
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const st = (s: any) => s.useStore.getState() as any;
// Read through the module so the file still loads on a build without the counter.
const departed = () => ((mw as any).engineStats?.departedMirrors ?? 0) as number;

function hub() {
  const ports: Array<{ deliver: (m: ReplicationMessage) => void }> = [];
  const blocked = new Set<ReplicationChannel>();
  return {
    // A blocked channel's posts reach nobody (a window that died mid-flight).
    block(ch: ReplicationChannel) { blocked.add(ch); },
    channel(): ReplicationChannel {
      const subs = new Set<(m: ReplicationMessage) => void>();
      const port = { deliver: (m: ReplicationMessage) => queueMicrotask(() => subs.forEach((cb) => cb(m))) };
      ports.push(port);
      const ch: ReplicationChannel = {
        post: (m) => { if (blocked.has(ch)) return; for (const p of ports) if (p !== port) p.deliver(m); },
        onMessage: (cb) => { subs.add(cb); return () => subs.delete(cb); },
      };
      return ch;
    },
  };
}

// The owner Web Locks of one origin: a request holds its lock while the callback's promise is pending.
function locks() {
  const held = new Set<string>();
  return {
    held,
    request: (name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
      if (opts?.ifAvailable && held.has(name)) return Promise.resolve(cb(null));
      held.add(name);
      return Promise.resolve(cb({ name }));
    },
    query: async () => ({ held: [...held].map((name) => ({ name })) }),
  };
}

const CONFIG: PlatformConfig = {
  dbName: "departed",
  dbVersion: 1,
  registry: { sessions: { persistence: { kind: "collection", key: "sessions" }, localFirst: true, dispatchTable: { table: "sessions", kind: "collection" } } },
  syncRegistry: { sessions: { kind: "collection", isDelta: true } },
  landLocksOnAck: false,
  forceSameValueWrites: false,
};

function makeStore(lockManager: any) {
  const built = createLocalFirstStore(CONFIG, () => ({
    sessions: {} as Record<string, any>,
    pending: {} as Record<string, any>,
    feed: sync(function (this: any, rows: any[]) { built.syncEngine.syncTable(this, "sessions", rows, { isDelta: true }); }),
    // Two cells in one write, so the sweep's count is per cell.
    edit: action(function (this: any, id: string, title: string, n: number) { const r = this.sessions[id]; if (r) { r.title = title; r.n = n; } }),
    _applyReplication: sync(function (this: any, updates: any[]) {
      for (const u of updates) if (u.upserts?.length) built.syncEngine.syncTable(this, u.key, u.upserts, { isDelta: true, force: true });
    }),
  }), { retryDelays: [], lockManager, stampClock: null });
  return built;
}

// A host and two followers of one origin: one outbox (IndexedDB) and one set of owner locks (none with
// `noLocks`, as where Web Locks are unavailable).
function origin(opts: { noLocks?: boolean } = {}) {
  const h = hub();
  const lm = locks();
  const manager = opts.noLocks ? null : lm;
  const outbox = new Map<string, OutboxEntry>();
  const wireOutbox = (S: any) => st(S)._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
    async (id: string, edit: (e: any) => any) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); },
  );
  const H = makeStore(manager);
  const host = createReplicationHost({
    hostId: "h", channel: h.channel(), getState: () => st(H), replicatedKeys: ["sessions"], isCollectionKey: (k) => k === "sessions",
    applyUpdates: (u) => st(H)._applyReplication(u),
    onPeerWrite: (u) => st(H)._notePeerWrite(u, true),
  });
  st(H)._setIDBWrite((p: any[], s: any, meta: any) => host.tee(p, s, meta));
  wireOutbox(H);
  // The server: every call the host sends lands.
  const server: Array<{ action: string; rows: any }> = [];
  st(H)._setDispatch(async (a: string, _args: any, grouped: any) => { server.push({ action: a, rows: structuredClone(grouped?.sessions ?? {}) }); return {}; });
  const follower = (selfId: string) => {
    const F = makeStore(manager);
    wireOutbox(F);
    // The window's replication runtime; `restart` stops it (its goodbye) and starts a new one over the same store,
    // as a host swap or an account switch does, while the page and its owner lock live on.
    const start = () => {
      const ch = h.channel();
      const rt = createReplicationFollower({
        selfId, channel: ch, replicatedKeys: ["sessions"], isCollectionKey: (k) => k === "sessions",
        applyUpdates: (u) => st(F)._applyReplication(u), getState: () => st(F), helloRetryMs: 5,
        onOwnEcho: (u) => st(F)._noteOwnEcho(u),
        onPeerWrite: (u) => st(F)._notePeerWrite(u, false),
      });
      st(F)._setActionTee((n: string, p: any[], s: any, meta: any) => rt.mutTee(n, p, s, meta));
      return { rt, ch };
    };
    const w = { F, ...start(), owner: st(F)._outboxOwnerOf() as string };
    const restart = () => { w.rt.stop(); Object.assign(w, start()); };
    // The page closes: its goodbye, and its owner lock goes with it.
    const close = () => { w.rt.stop(); lm.held.delete(`platform-outbox-owner:${w.owner}`); };
    return Object.assign(w, { restart, close });
  };
  return { H, hub: h, lm, outbox, server, follower };
}

const view = (S: any) => ({ title: st(S).sessions[SID]?.title, n: st(S).sessions[SID]?.n });
const mirrorOf = (S: any) => st(S).pending[`sessions:${SID}:title`];

// The follower writes offline (no dispatch bound): its row waits on disk under its owner, mirrored on the host.
async function writeOffline(opts: { noLocks?: boolean } = {}) {
  const o = origin(opts);
  const f1 = o.follower("w1");
  const f2 = o.follower("w2");
  for (const S of [o.H, f1.F, f2.F]) st(S).feed([{ _id: SID, title: "s", n: 0, updated_at: 1 }]);
  await tick();
  st(f1.F).edit(SID, "x", 1);
  await tick(20);
  expect(mirrorOf(o.H)).toMatchObject({ value: "x", mirror: true, origin: f1.owner });
  expect([...o.outbox.values()].map((e) => e.owner)).toEqual([f1.owner]);
  for (const S of [o.H, f2.F]) expect(view(S)).toEqual({ title: "x", n: 1 });
  return { ...o, f1, f2 };
}

describe("RC34 departed-owner mirrors (soak 100584)", () => {
  it("a departed follower's write that its outbox row still carries keeps its mirror, and the host adopts and sends the row", async () => {
    const o = await writeOffline();
    const before = departed();
    // The follower closes: goodbye, and its owner lock goes with the page.
    o.f1.close();
    await tick(20);
    // The row still carries the write: every window keeps showing it.
    expect(mirrorOf(o.H)).toMatchObject({ value: "x", mirror: true });
    for (const S of [o.H, o.f2.F]) expect(view(S)).toEqual({ title: "x", n: 1 });
    // The host's next drain adopts the dead window's row and sends it.
    st(o.H)._drainOutbox();
    await tick(40);
    expect(o.server).toEqual([{ action: "edit", rows: { [SID]: { title: "x", n: 1 } } }]);
    expect(o.outbox.size).toBe(0);
    expect(departed() - before).toBe(0);
    for (const S of [o.H, o.f2.F]) expect(view(S)).toEqual({ title: "x", n: 1 });
  });

  it("a departed follower's write no row carries: on its goodbye the host drops the mirror and every window shows the server's value", async () => {
    const o = await writeOffline();
    // The server moves on while the mirror holds "x" over the title: the mirror has seen "s2".
    st(o.H).feed([{ _id: SID, title: "s2", n: 0, updated_at: 2 }]);
    st(o.f2.F).feed([{ _id: SID, title: "s2", n: 0, updated_at: 2 }]);
    await tick();
    expect(view(o.H)).toEqual({ title: "x", n: 1 });
    // The write's row is gone from disk (refused, its release never reached the host), then the follower closes:
    // its goodbye, and its owner lock released with the page.
    o.outbox.clear();
    const before = departed();
    o.f1.close();
    await tick(30);
    // No reload: the mirrors are gone, the title takes the value the mirror saw (s2), n the base it was planted over.
    expect(mirrorOf(o.H)).toBeUndefined();
    expect(st(o.H).pending[`sessions:${SID}:n`]).toBeUndefined();
    for (const S of [o.H, o.f2.F]) expect(view(S)).toEqual({ title: "s2", n: 0 });
    expect(departed() - before).toBe(2);
    expect(o.server).toEqual([]);
  });

  it("a follower that dies without a goodbye: the host's next drain pass drops its mirrors once its owner lock is gone", async () => {
    const o = await writeOffline();
    o.outbox.clear();
    const before = departed();
    // The page dies: nothing more reaches the channel, and its owner lock is released.
    o.hub.block(o.f1.ch);
    o.f1.rt.stop();
    await tick(20);
    // Nothing has told the host yet.
    expect(mirrorOf(o.H)).toMatchObject({ value: "x", mirror: true });
    expect(departed() - before).toBe(0);
    o.lm.held.delete(`platform-outbox-owner:${o.f1.owner}`);
    st(o.H)._drainOutbox();
    await tick(30);
    expect(mirrorOf(o.H)).toBeUndefined();
    for (const S of [o.H, o.f2.F]) expect(view(S)).toEqual({ title: "s", n: 0 });
    expect(departed() - before).toBe(2);
    expect(o.server).toEqual([]);
  });
});

// RC35 (jx70wn8): a goodbye is a reason to look, and the owner lock says whether the window is gone. A follower whose
// replication restarts (a host swap, an account switch) says goodbye and lives on, holding its owner lock.
describe("RC35 departed-owner mirrors: a goodbye drops mirrors only from a window that is gone", () => {
  it("a live follower whose replication stops and restarts keeps its mirrors on the host, and its write still shows everywhere", async () => {
    const o = await writeOffline();
    o.outbox.clear();
    const before = departed();
    o.f1.restart();
    await tick(30);
    // Goodbye posted, owner lock still held: nothing is dropped.
    expect(o.lm.held.has(`platform-outbox-owner:${o.f1.owner}`)).toBe(true);
    expect(mirrorOf(o.H)).toMatchObject({ value: "x", mirror: true, origin: o.f1.owner });
    expect(st(o.H).pending[`sessions:${SID}:n`]).toMatchObject({ value: 1, mirror: true });
    for (const S of [o.H, o.f1.F, o.f2.F]) expect(view(S)).toEqual({ title: "x", n: 1 });
    // A drain pass on the host sees the owner alive too.
    st(o.H)._drainOutbox();
    await tick(30);
    expect(mirrorOf(o.H)).toMatchObject({ value: "x", mirror: true });
    for (const S of [o.H, o.f1.F, o.f2.F]) expect(view(S)).toEqual({ title: "x", n: 1 });
    expect(departed() - before).toBe(0);
  });

  it("a follower that closes (goodbye, owner lock released) loses its mirrors on the host, as before", async () => {
    const o = await writeOffline();
    o.outbox.clear();
    const before = departed();
    o.f1.close();
    await tick(30);
    expect(mirrorOf(o.H)).toBeUndefined();
    expect(st(o.H).pending[`sessions:${SID}:n`]).toBeUndefined();
    for (const S of [o.H, o.f2.F]) expect(view(S)).toEqual({ title: "s", n: 0 });
    expect(departed() - before).toBe(2);
  });

  it("with no lock manager, a goodbye still drops the mirrors (nothing can say the window lives)", async () => {
    const o = await writeOffline({ noLocks: true });
    o.outbox.clear();
    const before = departed();
    o.f1.rt.stop();
    await tick(30);
    expect(mirrorOf(o.H)).toBeUndefined();
    for (const S of [o.H, o.f2.F]) expect(view(S)).toEqual({ title: "s", n: 0 });
    expect(departed() - before).toBe(2);
  });
});
