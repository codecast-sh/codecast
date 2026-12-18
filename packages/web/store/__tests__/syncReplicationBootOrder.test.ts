import { afterEach, describe, expect, it } from "bun:test";
import { createReplicationHost, type ReplicationMessage } from "@platform/engine";
import { afterCacheHydration, replicationChannelName, replicationTransport, startSyncReplication, stopSyncReplication } from "../syncReplication";
import { useInboxStore } from "../inboxStore";

// A follower asks its host for a snapshot only after its disk cache has
// landed. Asked at once, the host's snapshot (394 chunks, about 4 s of main
// thread) landed on a store IndexedDB had not filled, every row a change, and
// the reads that paint a page from disk in 2 s waited behind it until 8 s
// (ct-113945).

function makeHub(grantLock: boolean) {
  const members = new Map<string, Set<(e: MessageEvent) => void>>();
  class FakeBroadcastChannel {
    private own = new Set<(e: MessageEvent) => void>();
    private closed = false;
    constructor(public name: string) {}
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
    request: (_name: string, _o: unknown, cb: () => unknown) => (grantLock ? Promise.resolve().then(() => cb()) : new Promise(() => {})),
  };
  return { FakeBroadcastChannel, lockManager };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

describe("follower boot order", () => {
  const g = globalThis as any;
  let saved: Record<string, unknown> = {};
  const closers: Array<() => void> = [];

  function install(grantLock: boolean) {
    const hub = makeHub(grantLock);
    saved = { window: g.window, BroadcastChannel: g.BroadcastChannel, navigator: g.navigator };
    g.window = g.window ?? globalThis;
    g.BroadcastChannel = hub.FakeBroadcastChannel;
    g.navigator = { ...(g.navigator ?? {}), locks: hub.lockManager };
  }

  // A living host holding `rows`, and every message on the shared channel.
  function livingHost(rows: Record<string, any>) {
    const transport = replicationTransport(replicationChannelName("userA"), "hostX");
    const seen: ReplicationMessage["type"][] = [];
    const unsubscribe = transport.channel.onMessage((m) => { seen.push(m.type); });
    const host = createReplicationHost({
      hostId: "hostX",
      channel: transport.channel,
      getState: () => ({ sessions: rows }),
      replicatedKeys: ["sessions"],
      isCollectionKey: () => true,
      applyUpdates: () => {},
    });
    closers.push(() => { unsubscribe(); host.stop(); transport.close(); });
    return { seen };
  }

  afterEach(() => {
    stopSyncReplication();
    for (const close of closers.splice(0)) close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k]; else g[k] = v;
    }
    useInboxStore.setState({ sessions: {} } as any);
  });

  it("asks for the snapshot only once the disk cache has landed", async () => {
    install(false);
    const { seen } = livingHost({ s1: { _id: "s1", title: "from the host" } });
    const hydration = deferred();
    startSyncReplication({ eligible: true, principalId: "userA", hydrated: hydration.promise });
    await settle();
    expect(seen).not.toContain("hello");
    expect(useInboxStore.getState().syncRole).toBe("host");
    expect((useInboxStore.getState() as any).sessions?.s1).toBeUndefined();

    hydration.resolve();
    await settle();
    expect(seen).toContain("hello");
    expect(useInboxStore.getState().syncRole).toBe("follower");
    expect((useInboxStore.getState() as any).sessions?.s1?.title).toBe("from the host");
  });

  it("a failed hydration still lets the window follow", async () => {
    install(false);
    const { seen } = livingHost({ s1: { _id: "s1", title: "from the host" } });
    startSyncReplication({ eligible: true, principalId: "userA", hydrated: Promise.reject(new Error("disk")) });
    await settle();
    expect(seen).toContain("hello");
    expect(useInboxStore.getState().syncRole).toBe("follower");
  });

  it("rows disk already put in the store land from the snapshot as no-ops", async () => {
    install(false);
    const row = { _id: "s1", title: "same on disk and host" };
    livingHost({ s1: row });
    useInboxStore.setState({ sessions: { s1: { ...row } } } as any);
    const before = (useInboxStore.getState() as any).sessions;
    startSyncReplication({ eligible: true, principalId: "userA", hydrated: Promise.resolve() });
    await settle();
    expect(useInboxStore.getState().syncRole).toBe("follower");
    expect((useInboxStore.getState() as any).sessions).toBe(before);
  });

  it("a window elected host before its disk cache lands never asks", async () => {
    install(true);
    const { seen } = livingHost({});
    const hydration = deferred();
    startSyncReplication({ eligible: true, principalId: "userA", hydrated: hydration.promise });
    await settle();
    hydration.resolve();
    await settle();
    expect(seen).not.toContain("hello");
    expect(useInboxStore.getState().syncRole).toBe("host");
  });

  it("a window stopped before its disk cache lands never asks", async () => {
    install(false);
    const { seen } = livingHost({});
    const hydration = deferred();
    startSyncReplication({ eligible: true, principalId: "userA", hydrated: hydration.promise });
    stopSyncReplication();
    hydration.resolve();
    await settle();
    expect(seen).not.toContain("hello");
  });
});

describe("afterCacheHydration", () => {
  it("runs once, on hydration or at the cap, whichever comes first", async () => {
    let runs = 0;
    const never = new Promise<void>(() => {});
    afterCacheHydration(never, 5, () => { runs++; });
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(1);

    const h = deferred();
    afterCacheHydration(h.promise, 5, () => { runs++; });
    h.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(2);
  });

  it("never runs after cancel", async () => {
    let runs = 0;
    const h = deferred();
    const cancel = afterCacheHydration(h.promise, 5, () => { runs++; });
    cancel();
    h.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(0);
  });
});
