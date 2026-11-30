import { describe, expect, it } from "bun:test";
import { action, sync } from "./middleware";
import { createLocalFirstStore } from "./store";
import { createReplicationFollower, createReplicationHost, type ReplicationChannel } from "./replicationRuntime";
import type { ReplicationMessage } from "./replication";
import type { PlatformConfig } from "./types";

// RC30b soak mid promote-km 366: a follower writes a cell, and before its row is sent the host writes the same value
// over its mirror of it (a forced cell, RC23). The host's write reached the follower with nothing saying the cell was
// unlocked, so the follower took it for a newer write: it settled its own lock and trimmed the cell off its row on
// disk. The host's send was refused, the follower's row went out without the cell, and the host's mirror, which no
// window held any more, hid the server's value until the page went, its cache keeping the stale value for good.
// A host's forced and no-op cells now reach followers marked unlocked, so rule 254 keeps the follower's lock.

function hub() {
  const ports: Array<{ deliver: (m: ReplicationMessage) => void }> = [];
  const blocked = new Set<ReplicationChannel>();
  return {
    // A blocked channel's posts reach nobody (its window's writes never reach the host).
    block(ch: ReplicationChannel, on: boolean) { if (on) blocked.add(ch); else blocked.delete(ch); },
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

const CONFIG: PlatformConfig = {
  dbName: "test",
  dbVersion: 1,
  registry: { sessions: { persistence: { kind: "collection", key: "sessions" }, localFirst: true, dispatchTable: { table: "sessions", kind: "collection" } } },
  syncRegistry: { sessions: { kind: "collection", isDelta: true } },
  // Codecast's settings: locks retire on the server's echo, and same-value widening off (RC30).
  landLocksOnAck: false,
  forceSameValueWrites: false,
  // A patch-only action, as 366's editMany: a trim takes the cell off what is sent.
  patchOnlyActions: ["rename"],
};

function makeStore(retryDelays: number[] = []) {
  const built = createLocalFirstStore(CONFIG, () => ({
    sessions: {} as Record<string, any>,
    pending: {} as Record<string, any>,
    feed: sync(function (this: any, rows: any[]) { built.syncEngine.syncTable(this, "sessions", rows, { isDelta: true }); }),
    rename: action(function (this: any, id: string, title: string) { const r = this.sessions[id]; if (r) r.title = title; }),
    _applyReplication: sync(function (this: any, updates: any[]) {
      for (const u of updates) if (u.upserts?.length) built.syncEngine.syncTable(this, u.key, u.upserts, { isDelta: true, force: true });
    }),
  }), { retryDelays, lockManager: null });
  return built;
}

const SID = "k".repeat(32);
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const st = (s: any) => s.useStore.getState() as any;

function pair(followerRetryDelays: number[] = []) {
  const h = hub();
  const H = makeStore();
  const host = createReplicationHost({
    hostId: "h", channel: h.channel(), getState: () => st(H), replicatedKeys: ["sessions"], isCollectionKey: (k) => k === "sessions",
    applyUpdates: (u) => st(H)._applyReplication(u),
    onPeerWrite: (u) => st(H)._notePeerWrite(u, true),
  });
  st(H)._setIDBWrite((p: any[], s: any, meta: any) => host.tee(p, s, meta));
  const hostFails: Array<(e: any) => void> = [];
  st(H)._setDispatch(() => new Promise((_res, rej) => { hostFails.push(rej); }));
  const F = makeStore(followerRetryDelays);
  const outbox = new Map<string, any>();
  st(F)._setOutbox(async (e: any) => { outbox.set(e.id, e); }, async (id: string) => { outbox.delete(id); }, async () => [...outbox.values()],
    async (id: string, edit: (e: any) => any) => { const cur = outbox.get(id); const next = cur && edit(structuredClone(cur)); if (next) outbox.set(id, next); });
  const fch = h.channel();
  const follower = createReplicationFollower({
    selfId: "w1", channel: fch, replicatedKeys: ["sessions"], isCollectionKey: (k) => k === "sessions",
    applyUpdates: (u) => st(F)._applyReplication(u), getState: () => st(F), helloRetryMs: 5,
    onOwnEcho: (u) => st(F)._noteOwnEcho(u),
    onPeerWrite: (u) => st(F)._notePeerWrite(u, false),
  });
  st(F)._setActionTee((n: string, p: any[], s: any, meta: any) => follower.mutTee(n, p, s, meta));
  return { H, F, outbox, hostFails, hub: h, fch };
}

describe("a host's same-value write over its mirror of a follower's unsent write (RC30b 366)", () => {
  it("leaves the follower's lock and cell in place, so its send lands the value and every window converges", async () => {
    const { H, F, outbox, hostFails } = pair();
    st(H).feed([{ _id: SID, title: "s", updated_at: 1 }]);
    st(F).feed([{ _id: SID, title: "s", updated_at: 1 }]);
    await tick();
    // The follower writes with no dispatch wired yet (offline): the row waits on disk.
    st(F).rename(SID, "x");
    await tick();
    expect(st(H).pending[`sessions:${SID}:title`]).toMatchObject({ value: "x", mirror: true });
    const lock = st(F).pending[`sessions:${SID}:title`]?.lock;
    expect(lock).toBeDefined();
    // The host's user writes the same value: a forced cell behind its mirror, and its send is refused.
    st(H).rename(SID, "x");
    await tick();
    // The follower keeps its lock, and its row on disk still carries the cell.
    expect(st(F).pending[`sessions:${SID}:title`]?.lock).toBe(lock);
    expect([...outbox.values()].some((e) => e.patches?.sessions?.[SID]?.title === "x")).toBe(true);
    hostFails.shift()?.(new Error("refused"));
    await tick();
    // Back online: the follower's row goes out with the cell, the server takes it and pushes it to everyone.
    const sent: any[] = [];
    st(F)._setDispatch(async (...call: any[]) => { sent.push(call); return {}; });
    st(F)._drainOutbox();
    await tick(30);
    if (process.env.DBG) console.log("SENT", JSON.stringify(sent).slice(0, 600));
    // The send carries the cell under the follower's own lock.
    expect(sent.some((c) => c[0] === "rename" && c[2]?.sessions?.[SID]?.title === "x" && JSON.stringify(c).includes(`"lock":"${lock}"`))).toBe(true);
    st(H).feed([{ _id: SID, title: "x", updated_at: 2 }]);
    st(F).feed([{ _id: SID, title: "x", updated_at: 2 }]);
    await tick();
    expect(st(H).sessions[SID].title).toBe("x");
    expect(st(F).sessions[SID].title).toBe("x");
  });
});

// RC32 soak outbox@fresh-default 100760: a follower's send of one value (w) failed for a moment, and while it waited
// to retry the follower wrote the cell back (x), held behind w. The host then wrote x's value with no lock (a no-op
// over its mirror of x). Still in flight, w was not trimmed on disk, and the host's unlocked cell registered no
// writer, so w's retry went out with its value after the host's: the server ended on w's value. An unlocked peer
// cell now owns the cell in rows of another value, so w's retry is trimmed and only x's value goes out.
describe("a host's unlocked same-value cell over a follower's send waiting to retry (RC32 soak 100760)", () => {
  it("takes the retrying send of the other value off the wire", async () => {
    const { H, F, hostFails } = pair([80]);
    st(H).feed([{ _id: SID, title: "s", updated_at: 1 }]);
    st(F).feed([{ _id: SID, title: "s", updated_at: 1 }]);
    await tick();
    // Every attempt the follower makes; its first one fails for a moment and the send waits to retry.
    const sent: string[] = [];
    st(F)._setDispatch(async (_a: string, _args: any, grouped: any) => {
      sent.push(grouped?.sessions?.[SID]?.title);
      if (sent.length === 1) throw new Error("Your request timed out");
      return {};
    });
    st(F).rename(SID, "y");
    await tick();
    expect(sent).toEqual(["y"]);
    // Written while "y" waits to retry: held behind it.
    st(F).rename(SID, "x");
    await tick();
    expect(sent).toEqual(["y"]);
    expect(st(H).pending[`sessions:${SID}:title`]).toMatchObject({ value: "x", mirror: true });
    // The host's user writes "x" again over its mirror: a cell with no lock, and the host's send goes out.
    st(H).rename(SID, "x");
    await tick();
    expect(hostFails.length).toBe(1);
    // The retry of "y" would land after the host's "x": it is trimmed, and only "x" goes out.
    await tick(150);
    if (process.env.DBG) console.log("SENT", JSON.stringify(sent));
    expect(sent.slice(1)).toEqual(["x"]);
  });
});
