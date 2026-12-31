// Two windows of one browser, both open as the sign-in ends and both there for
// the next one: two connections to one database, each with its own copy of what
// was typed. Run by typedInputAcrossSignIn.test.ts in a process of its own.
import "fake-indexeddb/auto";
import { expect } from "bun:test";
import { AUTH_JWT_STORAGE_KEY as JWT, issueFakeToken, mapStorage } from "./fakeAuthToken";

(globalThis as any).window ??= globalThis;
(globalThis as any).localStorage = mapStorage();
localStorage.setItem(JWT, issueFakeToken("ada"));
const { default: Dexie } = await import("dexie");
const { CACHE_SCHEMA_VERSION } = await import("../../idbCache");
const { COLLECTION_INDEXES } = await import("../../clientSyncRegistry");
const { createCacheOwnership, diskNames, ownerStampRow } = await import("../../cacheOwnership");
const { purgeKeepingInput, takeRestoredChatSends } = await import("../../keptInput");
const { noteTypedEdits, takeTypedEdits } = await import("../../typedEdits");

const open = async () => {
  const db = new Dexie("two-windows") as any;
  db.version(CACHE_SCHEMA_VERSION).stores({ ...COLLECTION_INDEXES, meta: "key", conversationMessages: "convId, latestTimestamp", conversationUserMessages: "convId", dispatchOutbox: "id", dispatchOutboxStamp: "key" });
  await db.open();
  return db;
};
const windows = [await open(), await open()];
const end = (db: any, typed: any) => purgeKeepingInput(db, "ada", { typed, ownsDisk: (e) => diskNames("ada", e), stamp: ownerStampRow(null, "ended") });
const signIn = (db: any) => createCacheOwnership({
  db, sessions: db.table("sessions"), onServed: () => {},
  purge: (o) => purgeKeepingInput(db, "ada", { typed: null, ownsDisk: (e) => diskNames("ada", e), stamp: ownerStampRow("ada", o.reason) }),
}).ensureCacheOwnership();
const text = (draft_message: string) => ({ draft_message });
const line = { clientId: "line-1", channelId: "room", content: "look", opts: {} };
const edit = (id: string, at: number, value: any) => ({ key: "drafts" as const, id, at, value });

const older = { edits: [edit("c", 1, text("hel")), edit("sent", 1, text("already sent"))], chatSends: [line] };
const newer = { edits: [edit("c", 2, text("hello world, newest")), edit("sent", 2, null)], chatSends: [line] };
for (const [round, order] of [[newer, older], [older, newer], [newer, older]].entries()) {
  await Promise.all(windows[0].tables.map((table: any) => table.clear()));
  // The disk as the older window last wrote it: its whole map, with one draft nobody touched since.
  await windows[0].meta.bulkPut([ownerStampRow("ada", "seed"), { key: "drafts", value: { c: text("hel"), sent: text("already sent"), untouched: text("from last week") } }]);
  if (round < 2) for (const [i, typed] of order.entries()) await end(windows[i], typed);
  else await Promise.all(order.map((typed, i) => end(windows[i], typed)));
  // A window that still wrote after the purge leaves rows with nobody's name: the other way into the next sign-in.
  if (round === 1) await windows[0].table("sessions").put({ _id: "late" });
  expect(await Promise.all(windows.map(signIn))).toEqual(["ada", "ada"]);
  for (const db of windows) {
    expect((await db.meta.get("drafts")).value).toEqual({ c: text("hello world, newest"), untouched: text("from last week") });
  }
  expect(takeRestoredChatSends()).toEqual([line]);
  expect(takeRestoredChatSends()).toBeNull();
}

// What counts as typed here: a change to one draft, a clear too; never the drafts the server's first answer brings.
noteTypedEdits([{ path: ["drafts", "c", "draft_message"] }, { path: ["reviewComments", "d"] }, { path: ["sessions", "s"] }, { path: ["drafts"] }]);
noteTypedEdits([{ path: ["drafts", "elsewhere"] }, { path: ["clientStateInitialized"] }]);
const edits = takeTypedEdits();
expect([Object.keys(edits.drafts), Object.keys(edits.reviewComments)]).toEqual([["c"], ["d"]]);
expect(takeTypedEdits()).toEqual({});
console.log("two windows verified");
process.exit(0);
