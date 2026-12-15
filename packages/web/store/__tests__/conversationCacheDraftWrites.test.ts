import "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { expect, it } from "bun:test";
import Dexie from "dexie";
import { useInboxStore } from "../inboxStore";
import { _reopenForTests, flushConversationMessages, setHydrating } from "../idbCache";

await _reopenForTests({ indexedDB, IDBKeyRange });
setHydrating(false);

// The store hands the cache values it read inside a draft: rows carried over
// from the previous array, and the pagination object when a merge passes it
// through. mutative revokes those proxies when the draft ends, so the deferred
// write threw on serialization and the throw was swallowed. Streamed rows never
// reached the disk cache. These tests read the committed row, not the pending
// write, so they fail if any value reaching the cache is still a draft.

const CONV = "conv_draftwrite_aaaaaaaaaaaaaaaaaaaaa";
const msg = (n: number) => ({ _id: `m${n}`, role: "assistant", content: `row ${n}`, timestamp: n }) as any;

async function committedIds(): Promise<string[] | undefined> {
  const table = (Dexie.connections.find((db) => db.name === "codecast-store") as any).conversationMessages;
  const deadline = Date.now() + 5_000;
  let row = await table.get(CONV);
  while (Date.now() < deadline) {
    await Bun.sleep(20);
    row = await table.get(CONV);
    if (row && Date.now() > deadline - 4_500) break;
  }
  return row?.messages.map((m: any) => m._id);
}

function reset() {
  useInboxStore.setState({ messages: { [CONV]: [] }, pendingMessages: { [CONV]: [] }, pagination: {}, pending: {} });
  return useInboxStore.getState();
}

it("a streamed append persists, pagination passed through the draft included", async () => {
  const st = reset();
  st.setMessages(CONV, [msg(1), msg(2)], { hasMoreAbove: false, initialized: true });
  flushConversationMessages();
  await Bun.sleep(200);
  st.mergeMessages(CONV, [msg(3)], "append");
  flushConversationMessages();
  expect(await committedIds()).toEqual(["m1", "m2", "m3"]);
});

it("a live tail that keeps earlier rows persists", async () => {
  const st = reset();
  st.setMessages(CONV, [msg(1), msg(2)], { hasMoreAbove: false, initialized: true });
  flushConversationMessages();
  await Bun.sleep(200);
  st.applyTailMessages(CONV, 2, [msg(3), msg(4)], 4);
  flushConversationMessages();
  expect(await committedIds()).toEqual(["m1", "m2", "m3", "m4"]);
});

// ct-112091: a long conversation's live tail reads its loaded rows as plain
// objects. Paging older history in, then tail pushes, streamed rows and a
// stale tail result anchored behind the newest rows, leaves every row once and
// in order, older pages still held, and the disk copy the same rows.
it("paged-in history survives interleaved tail pushes, streamed rows and a stale tail", async () => {
  const st = reset();
  const row = (n: number, content = `row ${n}`, role = n % 5 === 0 ? "user" : "assistant") => ({ _id: `m${n}`, role, content, timestamp: n }) as any;
  st.setMessages(CONV, [21, 22, 23, 24, 25].map((n) => row(n)), { hasMoreAbove: true, initialized: true });
  st.mergeMessages(CONV, [11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map((n) => row(n)), "prepend", { hasMoreAbove: true });
  st.mergeMessages(CONV, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => row(n)), "prepend", { hasMoreAbove: false });
  st.applyTailMessages(CONV, 25, [row(26, "Streamed")], 26);
  st.mergeMessages(CONV, [row(27)], "append");
  st.applyTailMessages(CONV, 25, [row(26, "Streamed answer, grown"), row(27), row(28)], 28);
  st.mergeMessages(CONV, [row(28, "row 28 refreshed")], "append");
  // A stale result from an anchor the tail has since moved past.
  st.applyTailMessages(CONV, 23, [row(24), row(25), row(26, "Streamed answer, grown")], 26);
  st.applyTailMessages(CONV, 28, [row(29), row(30)], 30);

  const ids = Array.from({ length: 30 }, (_, i) => `m${i + 1}`);
  const rows = useInboxStore.getState().messages[CONV];
  expect(rows.map((m: any) => m._id)).toEqual(ids);
  expect(rows.find((m: any) => m._id === "m26").content).toBe("Streamed answer, grown");
  expect(rows.find((m: any) => m._id === "m28").content).toBe("row 28 refreshed");
  expect(useInboxStore.getState().pagination[CONV]?.hasMoreAbove).toBe(false);
  flushConversationMessages();
  expect(await committedIds()).toEqual(ids);
});
