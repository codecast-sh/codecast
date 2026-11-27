import { describe, expect, it } from "bun:test";
import type { ReplicationChannel, ReplicationMessage } from "@platform/engine";
import { useInboxStore } from "../inboxStore";
import { replicationFollowerFor, replicationHostFor } from "../syncReplication";
import { noteInputForTests, TYPING_QUIET_MS } from "../../lib/inputQuiet";

// ct-102784: a follower window applies the host's replicated batches the
// moment they arrive (MessagePort.onmessage, 200-430 ms on a busy account),
// even between two keystrokes. Bulk background work waits for a pause in
// typing (lib/inputQuiet.ts); a replicated batch must too, and land at once
// when nobody is typing.

function makeHub() {
  const listeners = new Map<string, (msg: ReplicationMessage) => void>();
  const channelFor = (name: string): ReplicationChannel => ({
    post: (msg) => {
      for (const [other, cb] of listeners) if (other !== name) setTimeout(() => cb(msg), 0);
    },
    onMessage: (cb) => {
      listeners.set(name, cb);
      return () => listeners.delete(name);
    },
  });
  return { channelFor };
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sessionTitle = (id: string) => (useInboxStore.getState().sessions as any)[id]?.title;

async function syncedPair(seed: Record<string, any> = {}) {
  const hub = makeHub();
  let hostState: any = { sessions: { ...seed } };
  const host = replicationHostFor("host", hub.channelFor("host"), () => hostState);
  let synced = false;
  const follower = replicationFollowerFor("follower", hub.channelFor("follower"), (s) => { synced = s; });
  for (let i = 0; i < 50 && !synced; i++) await tick(2);
  expect(synced).toBe(true);
  const push = (id: string, title: string) => {
    const row = { _id: id, session_id: `sess-${id}`, title, updated_at: Date.now() };
    hostState = { sessions: { ...hostState.sessions, [id]: row } };
    host.tee([{ op: "replace", path: ["sessions", id], value: row }], hostState);
  };
  // The host's echo of this follower's own write, as the host's tee sends it
  // while it applies the follower's mut (origin = the follower).
  const ownEcho = (id: string, title: string) => {
    hub.channelFor("host").post({
      type: "update", hostId: "host", seq: host.seq() + 1, origin: "follower",
      updates: [{ key: "sessions", upserts: [{ _id: id, session_id: `sess-${id}`, title }] }],
    } as ReplicationMessage);
  };
  return { push, ownEcho, follower, stop: () => { follower.stop(); host.stop(); } };
}

describe("a follower's replicated batches and typing (ct-102784)", () => {
  it("holds a host batch that arrives while the person types until the keys pause", async () => {
    const pair = await syncedPair();
    const id = "t".repeat(32);
    noteInputForTests();
    pair.push(id, "from host while typing");
    await tick(20);
    // Mid-typing: the batch must not have landed between keystrokes.
    expect(sessionTitle(id)).toBeUndefined();
    await tick(TYPING_QUIET_MS + 100);
    expect(sessionTitle(id)).toBe("from host while typing");
    pair.stop();
  });

  it("holds a requested snapshot that arrives mid-typing, then lands it whole", async () => {
    await tick(TYPING_QUIET_MS + 50);
    const id = "s".repeat(32);
    noteInputForTests();
    const pair = await syncedPair({ [id]: { _id: id, session_id: `sess-${id}`, title: "from snapshot", updated_at: Date.now() } });
    expect(sessionTitle(id)).toBeUndefined();
    await tick(TYPING_QUIET_MS + 100);
    expect(sessionTitle(id)).toBe("from snapshot");
    pair.stop();
  });

  it("runs an own echo after the host rows that preceded it, never before", async () => {
    await tick(TYPING_QUIET_MS + 50);
    const pair = await syncedPair();
    const id = "e".repeat(32);
    const echoed = "o".repeat(32);
    const real = useInboxStore.getState().forgetLockSeen;
    const seenAtEcho: Array<string | undefined> = [];
    useInboxStore.setState({ forgetLockSeen: ((...args: any[]) => { seenAtEcho.push(sessionTitle(id)); return (real as any)(...args); }) as any });
    try {
      noteInputForTests();
      pair.push(id, "host row before the echo");
      pair.ownEcho(echoed, "own write");
      await tick(20);
      expect(seenAtEcho).toEqual([]);
      await tick(TYPING_QUIET_MS + 100);
      expect(seenAtEcho).toEqual(["host row before the echo"]);
      // The echo's own row is never applied over this window's write.
      expect(sessionTitle(echoed)).toBeUndefined();
    } finally {
      useInboxStore.setState({ forgetLockSeen: real });
      pair.stop();
    }
  });

  it("a follower that stops lands what it held, so a promoted window misses nothing", async () => {
    await tick(TYPING_QUIET_MS + 50);
    const pair = await syncedPair();
    const id = "p".repeat(32);
    noteInputForTests();
    pair.push(id, "held at promotion");
    await tick(20);
    expect(sessionTitle(id)).toBeUndefined();
    pair.stop();
    expect(sessionTitle(id)).toBe("held at promotion");
  });

  it("lands a host batch at once when nobody is typing", async () => {
    await tick(TYPING_QUIET_MS + 50);
    const pair = await syncedPair();
    const id = "q".repeat(32);
    pair.push(id, "from host, quiet");
    await tick(20);
    expect(sessionTitle(id)).toBe("from host, quiet");
    pair.stop();
  });
});
