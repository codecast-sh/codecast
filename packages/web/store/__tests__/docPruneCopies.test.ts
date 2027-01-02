import "fake-indexeddb/auto";
import { stampCacheOwner } from "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "bun:test";
import Dexie from "dexie";
import { _reopenForTests, setHydrating, writePatchesToIDB } from "../idbCache";

import { useInboxStore } from "../inboxStore";
import { applyEntityIds } from "../../hooks/useSyncChangeFeed";
import { ingestDocDetail as ingest } from "../../hooks/useSyncDocs";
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
const asked: string[][] = [];
/** `decisions` is what getWithDocMany answers for the decisions it is asked for. */
const server = (rows: any[], decisions: any[] | Error = []) => ({ query: async (_fn: any, args: any) => {
  if (!args.decision_ids) return { docs: rows };
  asked.push(args.decision_ids);
  if (decisions instanceof Error) throw decisions;
  return decisions;
} });
const ingestDocDetail = (id: string, d: any, decisions: any[] | Error = []) => ingest(id, d, server([], decisions));
const feed = (rows: any[], decisions: any[] | Error = []) => applyEntityIds(server(rows, decisions), { sessions: [], tasks: [], docs: [ID], plans: [], projects: [] } as any);

const realSession = (globalThis as any).sessionStorage;
const session = new Map<string, string>();
(globalThis as any).sessionStorage = { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => void session.set(k, v), removeItem: (k: string) => void session.delete(k) };
afterEach(() => { session.clear(); asked.length = 0; });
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

  it("stays attached to its decision with fixed words, in the list, the open card and on disk, until the decision is fetched again", async () => {
    await held();
    const decision = { _id: "sd_a", question: "Paint the pier?", status: "pending", reexplain: { status: "done", text: "the whole text, shorter" } };
    const doc = { _id: ID, title: "Pier notes", content: "the whole text", updated_at: 1 };
    const other = { _id: "sd_b", decision: { _id: "sd_b", question: "Now?" }, doc: { ...doc, _id: "another", content: "other words" } };
    st().syncTable("sessionDecisions", [decision], { isDelta: true });
    st().syncTable("decisionDetails", [{ _id: "sd_a", decision, doc }, other], { isDelta: true });
    st().syncTable("trialCards", [{ _id: "tc_a", workspace: "team:t", decision: { _id: "sd_a" }, doc_md: "the whole text" }, { _id: "tc_b", workspace: "team:t", decision: { _id: "sd_b" }, doc_md: "other words" }]);
    await settle();
    await feed([]);
    await settle();
    const words = "a document limited to its owner";
    for (const row of [st().decisionDetails.sd_a, await db().decisionDetails.get("sd_a")]) expect(row.doc).toMatchObject({ _id: ID, title: words, content: words });
    expect(st().trialCards.tc_a.doc_md).toBe(words);
    expect(JSON.stringify([st().decisionDetails.sd_a, st().sessionDecisions.sd_a])).not.toContain("the whole text");
    expect(st().decisionDetails.sd_b.doc.content).toBe("other words");
    expect(st().trialCards.tc_b.doc_md).toBe("other words");
    st().syncTable("decisionDetails", [{ _id: "sd_a", decision, doc }], { isDelta: true });
    expect(st().decisionDetails.sd_a.doc.content).toBe("the whole text");
  });

  for (const [way, close] of [["the feed", (d: any) => feed([], d)], ["an open page", async (d: any) => ingestDocDetail(ID, null, d)]] as const) {
    it(`${way}: the server says what its decision still shows, asked once`, async () => {
      const words = "a document limited to its owner";
      const mine = { status: "done", text: "the whole text, shorter" };
      const decision = { _id: "sd_a", question: "Paint the pier?", status: "pending", reexplain: mine };
      const doc = { _id: ID, title: "Pier notes", content: "the whole text", updated_at: 1 };
      const hold = async () => {
        await held();
        asked.length = 0;
        st().syncTable("sessionDecisions", [decision], { isDelta: true });
        st().syncTable("decisionDetails", [{ _id: "sd_a", decision, doc }], { isDelta: true });
        st().syncTable("trialCards", [{ _id: "tc_a", workspace: "team:t", decision: { _id: "sd_a" }, doc_md: "the whole text" }]);
      };
      const seen = () => ({ doc: st().decisionDetails.sd_a.doc.content, title: st().decisionDetails.sd_a.doc.title, card: st().trialCards.tc_a.doc_md, detail: st().decisionDetails.sd_a.decision.reexplain ?? null, row: st().sessionDecisions.sd_a.reexplain ?? null });

      // Private and not limited: who is asked still reads it through the decision.
      await hold();
      await close([{ decision, doc }]);
      await settle();
      expect(asked).toEqual([["sd_a"]]);
      expect(seen()).toEqual({ doc: "the whole text", title: "Pier notes", card: "the whole text", detail: mine, row: mine });
      expect(st().docDetails[ID]).toBeUndefined();

      // Limited: the server answers with the fixed words and without the rewrite.
      const shut = { doc: words, title: words, card: words, detail: null, row: null };
      const { reexplain: _gone, ...bare } = decision;
      await hold();
      await close([{ decision: bare, doc: { ...doc, title: words, content: words } }]);
      await settle();
      expect(asked).toEqual([["sd_a"]]);
      expect(seen()).toEqual(shut);

      // No answer: closed.
      await hold();
      await close(new Error("offline"));
      await settle();
      expect(seen()).toEqual(shut);
    });
  }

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
