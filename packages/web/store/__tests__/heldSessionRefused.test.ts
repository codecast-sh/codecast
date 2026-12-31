// A session opened from its saved row that the server then refuses (deleted, or no longer shared) leaves this device:
// the next boot must not bring its row or its messages back. Read here from the disk itself.
import Dexie from "dexie";
import "fake-indexeddb/auto";
import { TEST_PRINCIPAL, stampCacheOwner } from "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as cache from "../idbCache";
import { followerPersistencePatches } from "../followerPersistence";
import { ensureHydrated, useInboxStore } from "../inboxStore";
import { setFollowerTee } from "../syncReplication";
import { applyMutAsHost, recordingFollowerTee } from "./replicationTestKit";

await cache._reopenForTests({ indexedDB, IDBKeyRange });
Dexie.dependencies.indexedDB = indexedDB;
Dexie.dependencies.IDBKeyRange = IDBKeyRange;
await stampCacheOwner();

const st = () => useInboxStore.getState() as any;
const GONE = "k".padEnd(32, "1");
const KEPT = "k".padEnd(32, "2");
const msg = (id: string) => ({ _id: `m-${id}`, role: "assistant" as const, content: "secret", timestamp: 10 });
const session = (id: string, more = {}) => ({ _id: id, session_id: id, title: id, updated_at: Date.now(), message_count: 1, user_id: TEST_PRINCIPAL, ...more });

/** What the next boot finds, once every write already asked for has landed. */
async function onDisk(id: string) {
  cache.flushConversationMessages();
  await new Promise((r) => setTimeout(r, 30));
  const saved = await cache.loadCache(["sessions"]);
  return { row: !!saved?.sessions?.[id], messages: await cache.loadConversationMessages(id) };
}

beforeEach(async () => {
  cache.setHydrating(false);
  st()._setIDBWrite(cache.writePatchesToIDB);
  useInboxStore.setState({ syncRole: "host", sessions: {}, conversations: {}, messages: {}, userMessages: {}, pagination: {}, pending: {} } as any);
  st().syncTable("sessions", [session(GONE, { _fromHeld: true }), session(KEPT)], { isDelta: true });
  for (const id of [GONE, KEPT]) {
    st().syncRecord("conversations", id, session(id));
    cache.writeConversationMessages(id, [msg(id)], {});
    cache.writeConversationUserMessages(id, [msg(id)]);
  }
  for (const id of [GONE, KEPT]) {
    const found = await onDisk(id);
    expect(found.row).toBe(true);
    expect(found.messages?.messages).toHaveLength(1);
    expect(found.messages?.userMessages).toHaveLength(1);
  }
});
afterEach(() => { setFollowerTee(st(), null); useInboxStore.setState({ syncRole: "host" } as any); });

function follow(): any[] {
  const posted: any[] = [];
  useInboxStore.setState({ syncRole: "follower" } as any);
  st()._setIDBWrite((patches: any, state: any) => cache.writePatchesToIDB(followerPersistencePatches(patches), state));
  setFollowerTee(st(), recordingFollowerTee(posted));
  return posted;
}

describe("a refused saved session leaves the disk", () => {
  for (const role of ["host", "follower"] as const) {
    for (const loaded of [true, false]) {
      it(`${role} window, messages ${loaded ? "in memory" : "not loaded"}`, async () => {
        if (role === "follower") follow();
        if (loaded) expect(await ensureHydrated(GONE)).toBe(true);
        st().settleHeldSession(GONE, null);
        expect(st().sessions[GONE]).toBeUndefined();
        expect(st().conversations[GONE]).toBeUndefined();
        expect(await onDisk(GONE)).toEqual({ row: false, messages: null });
        const kept = await onDisk(KEPT);
        expect(kept.row).toBe(true);
        expect(kept.messages?.messages).toHaveLength(1);
      });
    }
  }

  it("the host drops its copies when a follower is refused, and writes the row no more", async () => {
    const before = { sessions: st().sessions, conversations: st().conversations };
    const posted = follow();
    st().settleHeldSession(GONE, null);
    setFollowerTee(st(), null);
    // This store as the host now, still holding both rows.
    st()._setIDBWrite(cache.writePatchesToIDB);
    useInboxStore.setState({ syncRole: "host", ...before } as any);
    // A push the host took before it heard of the refusal wrote the row again.
    st().syncTable("sessions", [session(GONE, { title: "late" })], { isDelta: true });
    expect((await onDisk(GONE)).row).toBe(true);
    for (const mut of posted) applyMutAsHost(mut.updates);
    expect(st().sessions[GONE]).toBeUndefined();
    expect(st().conversations[GONE]).toBeUndefined();
    st().syncTable("sessions", [session(KEPT, { title: "moved" })], { isDelta: true });
    expect((await onDisk(GONE)).row).toBe(false);
  });

  it("a disk read under way when the refusal comes puts no messages back", async () => {
    const reading = ensureHydrated(GONE);
    st().settleHeldSession(GONE, null);
    expect(await reading).toBe(false);
    expect(st().messages[GONE]).toBeUndefined();
    expect(st().userMessages[GONE]).toBeUndefined();
  });
});
