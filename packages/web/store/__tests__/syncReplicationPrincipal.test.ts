import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { createReplicationFollower, createReplicationHost, type ReplicationChannel, type ReplicationMessage } from "@platform/engine";
import { CACHE_SCHEMA_VERSION } from "../idbCache";
import { replicationChannelName, replicationLockName, replicationTransport, startSyncReplication, stopSyncReplication } from "../syncReplication";
import { useInboxStore } from "../inboxStore";

// Replication is scoped to the account a window acts for: channel and lock
// names carry the principal, so a host and its followers share one account
// by construction and a window that signed in as someone else hears nothing
// from the previous account's host.

describe("replication names", () => {
  it("carry the principal", () => {
    expect(replicationChannelName("userA")).toBe(`codecast-replication-v1:${CACHE_SCHEMA_VERSION}:userA`);
    expect(replicationLockName("userA")).toBe(`codecast-sync-host:${CACHE_SCHEMA_VERSION}:userA`);
    expect(replicationChannelName("userA")).not.toBe(replicationChannelName("userB"));
  });
});

// A BroadcastChannel-like hub: channels with the same name see each other's
// posts, a closed channel neither sends nor receives.
function makeHub() {
  const opened: string[] = [];
  const locks: string[] = [];
  const members = new Map<string, Set<(e: MessageEvent) => void>>();
  class FakeBroadcastChannel {
    private own = new Set<(e: MessageEvent) => void>();
    private closed = false;
    constructor(public name: string) { opened.push(name); }
    postMessage(data: unknown) {
      if (this.closed) return;
      for (const fn of members.get(this.name) ?? []) {
        if (this.own.has(fn)) continue;
        queueMicrotask(() => fn({ data: structuredClone(data) } as MessageEvent));
      }
    }
    addEventListener(_t: string, fn: (e: MessageEvent) => void) {
      this.own.add(fn);
      if (!members.has(this.name)) members.set(this.name, new Set());
      members.get(this.name)!.add(fn);
    }
    removeEventListener(_t: string, fn: (e: MessageEvent) => void) {
      this.own.delete(fn);
      members.get(this.name)?.delete(fn);
    }
    close() {
      this.closed = true;
      for (const fn of this.own) members.get(this.name)?.delete(fn);
      this.own.clear();
    }
  }
  const lockManager = {
    request: (name: string, _opts: unknown, cb: () => unknown) => {
      locks.push(name);
      return Promise.resolve().then(() => cb());
    },
  };
  return { opened, locks, FakeBroadcastChannel, lockManager };
}

describe("startSyncReplication", () => {
  const g = globalThis as any;
  let saved: Record<string, unknown>;
  let hub: ReturnType<typeof makeHub>;
  beforeEach(() => {
    hub = makeHub();
    saved = { window: g.window, BroadcastChannel: g.BroadcastChannel, navigator: g.navigator };
    g.window = g.window ?? globalThis;
    g.BroadcastChannel = hub.FakeBroadcastChannel;
    g.navigator = { ...(g.navigator ?? {}), locks: hub.lockManager };
  });
  afterEach(() => {
    stopSyncReplication();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k]; else g[k] = v;
    }
  });

  it("does nothing for a window with no account", () => {
    const stop = startSyncReplication({ eligible: true, principalId: null });
    expect(hub.opened).toEqual([]);
    expect(hub.locks).toEqual([]);
    expect(useInboxStore.getState().syncRole).toBe("host");
    stop();
  });

  it("opens the account's channel and requests the account's lock", async () => {
    startSyncReplication({ eligible: true, principalId: "userA" });
    await new Promise((r) => setTimeout(r, 0));
    // The account's shared channel, and this window's own for snapshots addressed to it.
    expect(hub.opened).toHaveLength(2);
    expect(hub.opened[0]).toBe(replicationChannelName("userA"));
    expect(hub.opened[1]).toStartWith(`${replicationChannelName("userA")}:to:`);
    expect(hub.locks).toEqual([replicationLockName("userA")]);
    expect((window as any).__syncReplication().principalId).toBe("userA");
  });

  // A window that becomes the host in place (elected, or alone after the solo
  // wait) adopts the outbox a dead host left: it drains at once, as a page's
  // boot does, so the adopted rows' locks protect their cells from the next
  // push rather than from the next drain trigger (engine F43).
  it("an elected host drains the outbox when it takes the role", async () => {
    const state = useInboxStore.getState() as any;
    const real = state._drainOutbox;
    let drains = 0;
    state._drainOutbox = () => { drains++; };
    try {
      startSyncReplication({ eligible: true, principalId: "userA" });
      await new Promise((r) => setTimeout(r, 0));
      expect(useInboxStore.getState().syncRole).toBe("host");
      expect(drains).toBe(1);
    } finally {
      state._drainOutbox = real;
    }
  });

  it("a window alone after the solo wait drains the outbox when it takes the host role", async () => {
    const state = useInboxStore.getState() as any;
    const real = state._drainOutbox;
    let drains = 0;
    state._drainOutbox = () => { drains++; };
    jest.useFakeTimers();
    try {
      // The solo wait starts when the window asks a host, after its disk cache lands.
      startSyncReplication({ eligible: false, principalId: "userA", hydrated: Promise.resolve() });
      await Promise.resolve();
      jest.advanceTimersByTime(9000);
      expect(useInboxStore.getState().syncRole).toBe("host");
      expect(drains).toBe(1);
    } finally {
      jest.useRealTimers();
      state._drainOutbox = real;
    }
  });

  it("stopSyncReplication ends the old account's transport and leaves the window a host", async () => {
    startSyncReplication({ eligible: false, principalId: "userA" });
    stopSyncReplication();
    // A fresh start for the next account opens that account's channel, not the old one.
    startSyncReplication({ eligible: false, principalId: "userB" });
    expect(hub.opened.filter((n) => !n.includes(":to:"))).toEqual([replicationChannelName("userA"), replicationChannelName("userB")]);
    expect(useInboxStore.getState().syncRole).toBe("host");
  });
});

// Two windows on the engine runtimes: a host for account A, a follower that
// signed in as account B. Distinct channel names mean the follower never
// syncs from A's host, and a late message from A's host after the follower
// re-keyed lands nowhere because its old channel is closed.
describe("host and follower of different accounts", () => {
  function channelFor(hub: ReturnType<typeof makeHub>, name: string): { channel: ReplicationChannel; bc: InstanceType<typeof hub.FakeBroadcastChannel> } {
    const bc = new hub.FakeBroadcastChannel(name);
    return {
      bc,
      channel: {
        post: (msg: ReplicationMessage) => bc.postMessage(msg),
        onMessage: (cb) => {
          const handler = (e: MessageEvent) => cb(e.data);
          bc.addEventListener("message", handler);
          return () => bc.removeEventListener("message", handler);
        },
      },
    };
  }
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it("never sync, and a follower that switches accounts drops the old host's stream", async () => {
    const hub = makeHub();
    const state = { sessions: { s1: { _id: "s1", title: "account A's row" } } };
    const hostA = createReplicationHost({
      hostId: "hostA",
      channel: channelFor(hub, replicationChannelName("userA")).channel,
      getState: () => state,
      replicatedKeys: ["sessions"],
      isCollectionKey: () => true,
      applyUpdates: () => {},
    });
    const appliedB: unknown[] = [];
    const followerB = createReplicationFollower({
      selfId: "winB",
      channel: channelFor(hub, replicationChannelName("userB")).channel,
      replicatedKeys: ["sessions"],
      isCollectionKey: () => true,
      applyUpdates: (u) => appliedB.push(u),
      getState: () => ({}),
      helloRetryMs: 1,
    });
    await settle();
    expect(followerB.synced()).toBe(false);
    expect(appliedB).toEqual([]);

    // The same window as account A does sync, so the test proves scoping, not a dead harness.
    const appliedA: unknown[] = [];
    const winOnA = channelFor(hub, replicationChannelName("userA"));
    const followerA = createReplicationFollower({
      selfId: "winA",
      channel: winOnA.channel,
      replicatedKeys: ["sessions"],
      isCollectionKey: () => true,
      applyUpdates: (u) => appliedA.push(u),
      getState: () => ({}),
      helloRetryMs: 1,
    });
    await settle();
    expect(followerA.synced()).toBe(true);
    expect(JSON.stringify(appliedA)).toContain("account A's row");

    // That window signs in as account B: its old channel closes with its follower.
    followerA.stop();
    winOnA.bc.close();
    const before = appliedA.length;
    state.sessions = { s2: { _id: "s2", title: "late row from A" } } as any;
    hostA.tee([{ op: "replace", path: ["sessions"], value: state.sessions }] as any, state);
    await settle();
    expect(appliedA.length).toBe(before);
    followerB.stop();
    hostA.stop();
  });
});

// A snapshot is ~100 MB in a real store and every window that receives one
// pays to decode it. It must reach only the window that asked, while the
// live update stream still reaches everyone.
describe("replicationTransport", () => {
  const g = globalThis as any;
  let saved: unknown;
  let hub: ReturnType<typeof makeHub>;
  beforeEach(() => {
    hub = makeHub();
    saved = g.BroadcastChannel;
    g.BroadcastChannel = hub.FakeBroadcastChannel;
  });
  afterEach(() => {
    if (saved === undefined) delete g.BroadcastChannel; else g.BroadcastChannel = saved;
  });
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it("delivers a snapshot only to the follower that asked, and updates to all", async () => {
    const name = replicationChannelName("userA");
    const state: any = { sessions: { s1: { _id: "s1", title: "first" } } };
    const hostT = replicationTransport(name, "host");
    const host = createReplicationHost({
      hostId: "host", channel: hostT.channel, getState: () => state,
      replicatedKeys: ["sessions"], isCollectionKey: () => true, applyUpdates: () => {},
    });
    const seen: Record<string, ReplicationMessage[]> = { a: [], b: [] };
    const followers = (["a", "b"] as const).map((id) => {
      const t = replicationTransport(name, id);
      t.channel.onMessage((m) => seen[id].push(m));
      return { t, f: createReplicationFollower({
        selfId: id, channel: t.channel, replicatedKeys: ["sessions"],
        isCollectionKey: () => true, applyUpdates: () => {}, getState: () => ({}), helloRetryMs: 1000,
      }) };
    });
    await settle();
    expect(followers.every(({ f }) => f.synced())).toBe(true);
    const snapshotsTo = (id: string) => seen[id].filter((m) => m.type === "snapshot" || m.type === "snapshotChunk");
    expect(snapshotsTo("a").length).toBeGreaterThan(0);
    expect(snapshotsTo("a").every((m: any) => m.to === "a")).toBe(true);
    expect(snapshotsTo("b").every((m: any) => m.to === "b")).toBe(true);

    state.sessions = { ...state.sessions, s2: { _id: "s2", title: "second" } };
    host.tee([{ op: "add", path: ["sessions", "s2"], value: state.sessions.s2 }] as any, state);
    await settle();
    for (const id of ["a", "b"]) expect(seen[id].some((m) => m.type === "update")).toBe(true);
    expect(followers.every(({ f }) => f.synced())).toBe(true);

    for (const { t, f } of followers) { f.stop(); t.close(); }
    host.stop(); hostT.close();
  });
});
