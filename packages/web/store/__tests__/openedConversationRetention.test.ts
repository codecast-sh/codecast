import "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { expect, it } from "bun:test";
import Dexie from "dexie";
import { _reopenForTests, flushConversationMessages, loadCache, setHydrating, writeConversationMessages } from "../idbCache";
import { TEST_PRINCIPAL } from "./fixtures/signedInPrincipal";

// A thread whose last message is 42 days old, opened today, waited on the
// server at every load: boot dropped its row and the message prune dropped its
// messages, both by the thread's own age.
await _reopenForTests({ indexedDB, IDBKeyRange });
setHydrating(false);

const DAY = 24 * 60 * 60 * 1000;
const OPENED = `k${"1".padStart(31, "0")}`;
const UNOPENED = `k${"2".padStart(31, "0")}`;
const FRESH = `k${"3".padStart(31, "0")}`;
const old = Date.now() - 42 * DAY;
const db = Dexie.connections.find((d) => d.name === "codecast-store") as any;

async function seed() {
  const conv = (id: string) => ({ _id: id, title: id, updated_at: old });
  await db.meta.bulkPut([
    { key: "currentUser", value: { _id: TEST_PRINCIPAL } },
    { key: "conversations", value: { [OPENED]: conv(OPENED), [UNOPENED]: conv(UNOPENED) } },
    { key: "recentVisits", value: [{ kind: "session", key: OPENED, ts: Date.now() }, { kind: "page", key: "page:/tasks", ts: 1 }] },
  ]);
  await db.conversationMessages.bulkPut([OPENED, UNOPENED].map((convId) => ({ convId, messages: [{ _id: "m", timestamp: old }], pagination: {}, latestTimestamp: old })));
}

it("boot keeps the row of an old thread this device opened lately", async () => {
  await seed();
  const cached = await loadCache(["conversations", "recentVisits", "currentUser"]);
  expect(Object.keys(cached!.conversations)).toEqual([OPENED]);
});

it("the message prune keeps that thread's messages", async () => {
  await seed();
  writeConversationMessages(FRESH, [{ _id: "n", timestamp: Date.now() }], {});
  flushConversationMessages(); // the first flush prunes
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline && (await db.conversationMessages.get(UNOPENED))) await Bun.sleep(20);
  expect((await db.conversationMessages.toCollection().primaryKeys()).sort()).toEqual([OPENED, FRESH]);
});
