import "fake-indexeddb/auto";
import { stampCacheOwner } from "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "bun:test";
import Dexie from "dexie";
import { _reopenForTests, setHydrating, writePatchesToIDB } from "../idbCache";

import { useInboxStore } from "../inboxStore";
import { applyEntityIds } from "../../hooks/useSyncChangeFeed";
import { ingestDocDetail } from "../../hooks/useSyncDocs";
import { writeDocSyncCache } from "../../lib/docSyncCache";

await _reopenForTests({ indexedDB, IDBKeyRange });
Dexie.dependencies.indexedDB = indexedDB;
Dexie.dependencies.IDBKeyRange = IDBKeyRange;
await stampCacheOwner();
setHydrating(false);
(useInboxStore.getState() as any)._setIDBWrite(writePatchesToIDB);

const db = () => Dexie.connections.find((d) => d.name === "codecast-store") as any;
const ID = `k17doc${"a".repeat(26)}`;
const settle = () => Bun.sleep(40);
const st = () => useInboxStore.getState() as any;
const listRow = { _id: ID, title: "Pier notes", updated_at: 1 };
const detailRow = { ...listRow, content: "the whole text" };
/** What docs.webGetByIds answers: the row, or nothing once it is closed to this person. */
const server = (rows: any[]) => ({ query: async () => ({ docs: rows }) });
const feed = (rows: any[]) => applyEntityIds(server(rows), { sessions: [], tasks: [], docs: [ID], plans: [], projects: [] } as any);

const realSession = (globalThis as any).sessionStorage;
const session = new Map<string, string>();
(globalThis as any).sessionStorage = { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => void session.set(k, v), removeItem: (k: string) => void session.delete(k) };
afterEach(() => { session.clear(); });
process.on("exit", () => { (globalThis as any).sessionStorage = realSession; });

async function held() {
  st().clearFeedExcludes("docs", [ID]);
  st().syncTable("docs", [listRow], { isDelta: true });
  ingestDocDetail(ID, detailRow);
  st().syncMentionIndex("docs", [listRow]);
  writeDocSyncCache(ID, { type: "doc" }, 3);
  await settle();
  expect(st().docDetails[ID].content).toBe("the whole text");
  expect((await db().docDetails.get(ID)).content).toBe("the whole text");
}

describe("a doc the server no longer shows this person", () => {
  it("leaves the list, the body, the mention list, the editor's copy and the disk", async () => {
    await held();
    await feed([]);
    await settle();
    expect(st().docs[ID]).toBeUndefined();
    expect(st().docDetails[ID]).toBeUndefined();
    expect(st().mentionIndex.docs[ID]).toBeUndefined();
    expect(session.size).toBe(0);
    expect(await db().docs.get(ID)).toBeUndefined();
    expect(await db().docDetails.get(ID)).toBeUndefined();
  });

  it("comes back whole when it is opened again", async () => {
    await held();
    await feed([]);
    await feed([listRow]);
    expect(st().docs[ID].title).toBe("Pier notes");
    ingestDocDetail(ID, detailRow);
    expect(st().docDetails[ID].content).toBe("the whole text");
  });

  it("an open page's null drops the body from disk, and a later answer brings it back", async () => {
    await held();
    ingestDocDetail(ID, null);
    await settle();
    expect(await db().docDetails.get(ID)).toBeUndefined();
    ingestDocDetail(ID, detailRow);
    expect(st().docDetails[ID].content).toBe("the whole text");
  });
});
