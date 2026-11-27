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

async function syncedPair() {
  const hub = makeHub();
  let hostState: any = { sessions: {} };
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
  return { push, stop: () => { follower.stop(); host.stop(); } };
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
