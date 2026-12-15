// RC45 soak mid-boot 98 2f.n. A follower writes a cell twice while its first outbox read is still running, so both
// writes wait for the read. Meanwhile the host writes the cell (a later stamp) and sends it, and it is acked. When the
// read ends, the follower's first write goes out trimmed (its send drops a cell a later write owns), but the second,
// parked behind the first, put its row back on disk whole, the older value still in it. The follower closed before
// sending it, and the window that adopted its rows knew nothing of the host's write: it sent the older value, and the
// server ended on it. A held write now gives up the cells a later-stamped write owns, a peer's included, both on disk
// while it waits and when it is parked; the rest of its row still goes.
import { describe, expect, it } from "bun:test";
import { action, sync } from "./middleware";
import { createLocalFirstStore } from "./store";
import { createReplicationFollower, createReplicationHost, type ReplicationChannel } from "./replicationRuntime";
import type { ReplicationMessage } from "./replication";
import type { OutboxEntry, PlatformConfig } from "./types";

const SID = "k".repeat(32);
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const st = (s: any) => s.useStore.getState() as any;

function hub() {
  const ports: Array<{ deliver: (m: ReplicationMessage) => void }> = [];
  return {
    channel(): ReplicationChannel {
      const subs = new Set<(m: ReplicationMessage) => void>();
      const port = { deliver: (m: ReplicationMessage) => queueMicrotask(() => subs.forEach((cb) => cb(m))) };
      ports.push(port);
      return {
        post: (m) => { for (const p of ports) if (p !== port) p.deliver(m); },
        onMessage: (cb) => { subs.add(cb); return () => subs.delete(cb); },
      };
    },
  };
}

// The windows of one origin. `release` takes a closed window's locks away, as the browser does when its page goes.
function locks() {
  const held = new Map<string, number>();
  let current = 0;
  return {
    as<T>(win: number, fn: () => T): T { const was = current; current = win; try { return fn(); } finally { current = was; } },
    release(win: number) { for (const [name, w] of [...held]) if (w === win) held.delete(name); },
    request: (name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
      if (held.has(name)) return opts?.ifAvailable ? Promise.resolve(cb(null)) : new Promise(() => {});
      held.set(name, current);
      return Promise.resolve(cb({ name }));
    },
    query: async () => ({ held: [...held.keys()].map((name) => ({ name })) }),
  };
}

const CONFIG: PlatformConfig = {
  dbName: "held-peer-trim",
  dbVersion: 1,
  registry: { sessions: { persistence: { kind: "collection", key: "sessions" }, localFirst: true, dispatchTable: { table: "sessions", kind: "collection" } } },
  syncRegistry: { sessions: { kind: "collection", isDelta: true } },
  landLocksOnAck: false,
  forceSameValueWrites: false,
};

// The server: a send writes the cells its patch carries (an action whose cells were all trimmed off writes nothing).
function server() {
  const log: string[] = [];
  let title = "s";
  return {
    log,
    get title() { return title; },
    answer(win: string) {
      return (_a: string, _args: unknown, grouped: any) => {
        const t = grouped?.sessions?.[SID]?.title;
        if (t !== undefined) { title = t; log.push(`${win}:${t}`); }
        return Promise.resolve({});
      };
    },
  };
}

function makeStore(lm: ReturnType<typeof locks>, win: number, aheadMs = 0) {
  return lm.as(win, () => {
    const built = createLocalFirstStore(CONFIG, () => ({
      sessions: {} as Record<string, any>,
      pending: {} as Record<string, any>,
      feed: sync(function (this: any, rows: any[]) { built.syncEngine.syncTable(this, "sessions", rows, { isDelta: true }); }),
      rename: action(function (this: any, id: string, title: string) { const r = this.sessions[id]; if (r) r.title = title; }),
      _applyReplication: sync(function (this: any, updates: any[]) {
        for (const u of updates) if (u.upserts?.length) built.syncEngine.syncTable(this, u.key, u.upserts, { isDelta: true, force: true });
      }),
    }), { retryDelays: [], lockManager: lm, ...(aheadMs ? { stampClock: { read: () => Date.now() + aheadMs, write: () => {} } } : {}) });
    return built;
  });
}

// One shared outbox (IndexedDB); a window with `slowFirstRead` reads it that slowly until it has read it once.
function wireOutbox(s: any, outbox: Map<string, OutboxEntry>, slowFirstRead = 0) {
  let slow = slowFirstRead;
  st(s)._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => {
      if (slow) await tick(slow);
      const rows = [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts);
      slow = 0;
      return rows;
    },
    async (id: string, edit: (e: OutboxEntry) => OutboxEntry | undefined) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); },
  );
}

function windows(hostAheadMs = 0) {
  const h = hub();
  const lm = locks();
  const outbox = new Map<string, OutboxEntry>();
  const H = makeStore(lm, 1, hostAheadMs);
  const host = createReplicationHost({
    hostId: "h", channel: h.channel(), getState: () => st(H), replicatedKeys: ["sessions"], isCollectionKey: (k) => k === "sessions",
    applyUpdates: (u) => st(H)._applyReplication(u),
    onPeerWrite: (u) => st(H)._notePeerWrite(u, true),
  });
  st(H)._setIDBWrite((p: any[], s: any, meta: any) => host.tee(p, s, meta));
  wireOutbox(H, outbox);
  const F = makeStore(lm, 2);
  wireOutbox(F, outbox, 40);
  const follower = createReplicationFollower({
    selfId: "w2", channel: h.channel(), replicatedKeys: ["sessions"], isCollectionKey: (k) => k === "sessions",
    applyUpdates: (u) => st(F)._applyReplication(u), getState: () => st(F), helloRetryMs: 5,
    onOwnEcho: (u) => st(F)._noteOwnEcho(u),
    onPeerWrite: (u) => st(F)._notePeerWrite(u, false),
  });
  st(F)._setActionTee((n: string, p: any[], s: any, meta: any) => follower.mutTee(n, p, s, meta));
  for (const w of [H, F]) st(w).feed([{ _id: SID, title: "s", updated_at: 1 }]);
  return { lm, outbox, H, F };
}

// A window opened after another closed: it adopts the closed window's rows and sends them.
function adopter(lm: ReturnType<typeof locks>, outbox: Map<string, OutboxEntry>, srv: ReturnType<typeof server>) {
  const A = makeStore(lm, 3);
  wireOutbox(A, outbox);
  st(A).feed([{ _id: SID, title: srv.title, updated_at: 2 }]);
  st(A)._setDispatch(srv.answer("adopter"));
  return A;
}

// The cell's value in every row on disk that still carries it.
const onDisk = (outbox: Map<string, OutboxEntry>) => [...outbox.values()].map((e) => (e.patches as any)?.sessions?.[SID]?.title).filter((t) => t !== undefined);

describe("a held write and a later peer write of its cell (RC45 soak mid-boot 98 2f.n)", () => {
  it("an adopter never sends the follower's older value over the host's newer acked one", async () => {
    const { lm, outbox, H, F } = windows();
    const srv = server();
    await tick(20);
    // The follower comes online; its drain's first read of the outbox is slow. Its sends are never answered.
    st(F)._setDispatch(() => new Promise(() => {}));
    await tick(5);
    // Inside that read the follower writes the cell twice: both wait for the read.
    st(F).rename(SID, "a");
    st(F).rename(SID, "b");
    await tick(5);
    // The host writes the cell after it (a later stamp) and sends it; the server acks it.
    st(H)._setDispatch(srv.answer("host"));
    st(H).rename(SID, "zero");
    await tick(60);
    expect(srv.log).toEqual(["host:zero"]);
    // The follower's read has ended. Whatever its rows still carry on disk, the older values are not among them.
    expect(onDisk(outbox)).toEqual([]);
    // The follower closes before its rows are answered; a new window adopts them and sends them.
    lm.release(2);
    st(F)._setDispatch(() => new Promise(() => {}));
    adopter(lm, outbox, srv);
    await tick(80);
    expect(srv.log).toEqual(["host:zero"]);
    expect(srv.title).toBe("zero");
  });

  it("the host's newer write, unsent when its page closes, is adopted and lands; the follower's older values never do", async () => {
    const { lm, outbox, H, F } = windows();
    const srv = server();
    await tick(20);
    st(F)._setDispatch(srv.answer("follower"));
    await tick(5);
    st(F).rename(SID, "a");
    st(F).rename(SID, "b");
    await tick(5);
    // The host is offline: its newer write reaches the follower through replication and waits on disk.
    st(H).rename(SID, "zero");
    await tick(5);
    lm.release(1);
    await tick(80);
    // The follower adopts the closed host's row and sends it; its own older writes give the cell up.
    st(F)._drainOutbox();
    await tick(80);
    expect(srv.log.filter((x) => x.endsWith(":a") || x.endsWith(":b"))).toEqual([]);
    expect(srv.title).toBe("zero");
    expect(outbox.size).toBe(0);
  });

  // The host's clock runs a minute ahead. The follower sees the host's write and then writes the cell itself during
  // its first read: its write is the newer one, so it must not give the cell up. notePeerWrite moves the follower's
  // stamp clock past every peer stamp it sees, so its write is stamped after the host's whatever the clocks say.
  for (const hostOnline of [true, false]) it(`a follower's write made after seeing the ahead-clock host's write lands (host ${hostOnline ? "online" : "offline"})`, async () => {
    const { outbox, H, F } = windows(60_000);
    const srv = server();
    await tick(20);
    if (hostOnline) st(H)._setDispatch(srv.answer("host"));
    st(H).rename(SID, "zero");
    await tick(10);
    expect(st(F).sessions[SID].title).toBe("zero");
    // Now the follower comes online; inside its slow first read it writes the cell.
    st(F)._setDispatch(srv.answer("follower"));
    await tick(5);
    st(F).rename(SID, "one");
    await tick(120);
    st(F)._drainOutbox();
    await tick(60);
    expect(srv.title).toBe("one");
    expect(srv.log[srv.log.length - 1]).toBe("follower:one");
  });
});

