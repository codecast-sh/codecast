import "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { enqueueDispatch, loadOutbox, removeDispatch, _reopenForTests } from "../idbCache";
import { useInboxStore } from "../inboxStore";
import { makeAppDispatch } from "../../lib/hostedKick";
import { holdDeleteWitness } from "../temporarySlice";
import { registerReviewWindow } from "../temporaryReview";

// Delete now is a moment. The dialog showed the end of the session as of its read, so the press is sent once: a connection that drops
// after the read must not leave a delete in the outbox for a later send (a retry, a reconnect, a tab opened again), which would delete
// what nobody looked at. These run the real outbox (IndexedDB) and the dispatch the app builds (makeAppDispatch).

await _reopenForTests({ indexedDB, IDBKeyRange });

const ID = "k57temporaryoncesession0000000000";
const row = (over: Record<string, unknown> = {}) => ({ _id: ID, conversation_id: ID, phase: "active", rev: 1, created_at: Date.now() - 1000, delete_at: Date.now() + 3_600_000, ...over });
const st = () => useInboxStore.getState() as any;
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const calls: Array<{ action: string; args: unknown }> = [];
let down = false;
let answer: Record<string, unknown> | null = null;

async function clearOutbox() { for (const e of await loadOutbox()) await removeDispatch(e.id); }
async function connect() {
  calls.length = 0;
  st()._setOutbox(enqueueDispatch, removeDispatch, loadOutbox);
  st()._setDispatch(makeAppDispatch(async (a) => {
    calls.push({ action: a.action, args: a.args });
    if (down) throw new Error("Network connection lost");
    return answer ?? { status: "expired", rev: 2, delete_at: Date.now() + 3_600_000 };
  }, async () => {}));
}

describe("Delete now is sent once", () => {
  beforeEach(async () => {
    await clearOutbox();
    down = false;
    answer = null;
    useInboxStore.setState({ ...useInboxStore.getInitialState(), temporarySessions: { [ID]: row() }, sessions: { [ID]: { _id: ID, title: "probe" } }, conversations: { [ID]: { _id: ID } } } as any);
    await connect();
  });
  afterAll(() => { st()._setOutbox(null, null, null); });

  it("the connection drops after the read: the press is refused for good, nothing waits in the outbox, and the session is back on its clock", async () => {
    down = true;
    // The window that read the end of the session knows its connection is down (the hook reads the Convex client's).
    const off = registerReviewWindow(ID, { read: async () => null, shown: () => [], put: () => {}, connected: () => !down });
    holdDeleteWitness(st(), ID, { messages: 3, transcript: 0, tail: "3.abc" });
    const failure = await st().deleteTemporaryNow(ID).then(() => null, (e: Error) => e);
    await settle();
    off();
    expect(String((failure as Error | null)?.message)).toBe("Delete now needs a connection");
    expect(await loadOutbox()).toEqual([]);
    // The connection comes back: nothing is sent late.
    down = false;
    const before = calls.length;
    st()._drainOutbox();
    await settle();
    expect(calls.length).toBe(before);
    expect(st().temporarySessions[ID]?.phase).toBe("active");
  });

  it("a delete a previous page left in the outbox is sent like any other, and the server's answer settles it (its age is the server's to judge)", async () => {
    st()._setDispatch(null);
    // What the previous page left: the press, made an hour ago.
    await enqueueDispatch({ id: "left-over", action: "deleteTemporaryNow", args: [ID], patches: {}, result: { press: { window: "w", seq: 1, rev: 1, messages: 3, transcript: 0, tail: "3.abc", at: Date.now() - 3_600_000 } }, ts: Date.now() - 3_600_000 } as any);
    expect((await loadOutbox()).map((e) => e.action)).toEqual(["deleteTemporaryNow"]);
    answer = { status: "stale", rev: 1 };
    await connect();
    await settle(150);
    expect(calls.filter((c) => c.action === "deleteTemporaryNow")).toHaveLength(1);
    expect(await loadOutbox()).toEqual([]);
    expect(st().temporarySessions[ID]?.phase).toBe("active");
  });

  it("with the connection up a press goes out once and the outbox is empty after the answer", async () => {
    holdDeleteWitness(st(), ID, { messages: 3, transcript: 0, tail: "3.abc" });
    await st().deleteTemporaryNow(ID);
    await settle();
    expect(calls.filter((c) => c.action === "deleteTemporaryNow")).toHaveLength(1);
    expect(await loadOutbox()).toEqual([]);
  });
});
