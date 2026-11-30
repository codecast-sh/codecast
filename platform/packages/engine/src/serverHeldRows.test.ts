// Condition 1 (jx70wn8, RC30): only the server's word says the server holds a
// row. An edit of a row whose create is still on disk goes out without it only
// when a server push delivered the row to this page (serverHoldsRow), and a
// create is retired by its landing (deliveredByLanding) only on the same
// evidence. A row known from a local create stub or the shared cache is not.
import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, sync, type PlatformConfig } from "./index";
import type { OutboxEntry } from "./types";

const A = "a".repeat(32);
const CONFIG: PlatformConfig = {
  dbName: "server-held-rows",
  dbVersion: 1,
  registry: {
    items: { persistence: { kind: "collection", key: "items" }, localFirst: true, dispatchTable: { table: "item_rows", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { items: { isDelta: true } },
  // create is a create the server deduplicates; upsert is not (a call the server runs from its args, 400470).
  dedupedCreateActions: ["create"],
  // restore brings a deleted row back: its whole effect is that the row exists (rule (iii)).
  restoreActions: ["restore"],
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function page(outbox: Map<string, OutboxEntry>) {
  const platform = createLocalFirstStore<any>(CONFIG, () => ({
    items: {},
    pending: {},
    create: action(function (this: any, id: string) { this.items[id] = { _id: id, title: "c" }; }),
    upsert: action(function (this: any, id: string) { this.items[id] = { _id: id, title: "c" }; }),
    restore: action(function (this: any, id: string) { this.items[id] = { _id: id, title: "c" }; }),
    unarchive: action(function (this: any, id: string) { this.items[id].archived_at = null; }),
    rename: action(function (this: any, id: string, title: string) { this.items[id].title = title; }),
    syncItems: sync(function (this: any, rows: any[]) { platform.syncEngine.syncTable(this, "items", rows); }),
  }), { retryDelays: [], lockManager: null, stampClock: null });
  const store = platform.useStore;
  store.getState()._setOutbox(
    async (e: OutboxEntry) => { outbox.set(e.id, structuredClone(e)); },
    async (id: string) => { outbox.delete(id); },
    async () => [...outbox.values()].map((e) => structuredClone(e)).sort((a, b) => a.ts - b.ts),
  );
  return store;
}

// A page that died offline: its create of A and its edit of A wait on disk.
async function deadPage(outbox: Map<string, OutboxEntry>, edit: boolean) {
  const store = page(outbox);
  store.getState().create(A);
  if (edit) store.getState().rename(A, "x");
  await sleep(20);
  expect([...outbox.values()].map((e) => e.action)).toEqual(edit ? ["create", "rename"] : ["create"]);
  expect((outbox.values().next().value as OutboxEntry).locks?.some((l) => l.membership === "include")).toBe(true);
}

describe("condition 1: serverHoldsRow reads server-synced rows only", () => {
  it("a row known only from a local create stub: the edit still waits for its create", async () => {
    const outbox = new Map<string, OutboxEntry>();
    await deadPage(outbox, true);
    const store = page(outbox);
    // The row as the shared cache hydrates it: shown, no lock, never pushed by the server.
    store.setState({ items: { [A]: { _id: A, title: "x" } } } as any);
    const sent: string[] = [];
    store.getState()._setDispatch(async (a: string) => { sent.push(a); if (a === "create") throw new Error("network down"); return {}; });
    await sleep(40);
    expect(sent).toEqual(["create"]);
    expect([...outbox.values()].map((e) => e.action)).toEqual(["create", "rename"]);
  });

  it("a row synced from the server, created by another client: the edit goes out", async () => {
    const outbox = new Map<string, OutboxEntry>();
    await deadPage(outbox, true);
    const store = page(outbox);
    store.getState().syncItems([{ _id: A, title: "c", updated_at: 1 }]);
    const sent: string[] = [];
    store.getState()._setDispatch(async (a: string) => { sent.push(a); if (a === "create") throw new Error("network down"); return {}; });
    await sleep(40);
    expect(sent).toContain("rename");
  });
});

describe("condition 1: a create is retired by its landing only on the server's word", () => {
  it("a create whose include lock has not landed, on a row only a stub shows: it is sent, not retired", async () => {
    const outbox = new Map<string, OutboxEntry>();
    await deadPage(outbox, false);
    const store = page(outbox);
    store.setState({ items: { [A]: { _id: A, title: "c" } } } as any);
    const sent: string[] = [];
    store.getState()._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(40);
    expect(sent).toEqual(["create"]);
    expect(outbox.size).toBe(0);
  });

  it("a create of a row a server push delivered here: retired without a send", async () => {
    const outbox = new Map<string, OutboxEntry>();
    await deadPage(outbox, false);
    const store = page(outbox);
    store.getState().syncItems([{ _id: A, title: "c", updated_at: 1 }]);
    const sent: string[] = [];
    store.getState()._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(40);
    expect(sent).toEqual([]);
    expect(outbox.size).toBe(0);
  });

  it("a never-sent upsert of a row another page made (400470): it is sent, not retired by that row", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const dead = page(outbox);
    dead.getState().upsert(A);
    await sleep(20);
    expect([...outbox.values()].map((e) => e.action)).toEqual(["upsert"]);
    const store = page(outbox);
    store.getState().syncItems([{ _id: A, title: "other", updated_at: 1 }]);
    const sent: string[] = [];
    store.getState()._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(40);
    expect(sent).toEqual(["upsert"]);
    expect(outbox.size).toBe(0);
  });

  it("a never-sent restore of a row a server push shows (rule (iii)): retired without a send", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const dead = page(outbox);
    dead.getState().restore(A);
    await sleep(20);
    expect([...outbox.values()].map((e) => e.action)).toEqual(["restore"]);
    const store = page(outbox);
    store.getState().syncItems([{ _id: A, title: "c", updated_at: 1 }]);
    const sent: string[] = [];
    store.getState()._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(40);
    expect(sent).toEqual([]);
    expect(outbox.size).toBe(0);
  });

  // An archived row is still on the server with archived_at set, so its presence says nothing of an unarchive having
  // landed. An undeclared restore (codecast's restoreArchivedDoc) is never retired on a landing: a never-sent one is
  // sent, even while a push shows the row (jx70wn8, RC30).
  it("a never-sent unarchive of a row a push shows still archived: it is sent", async () => {
    const outbox = new Map<string, OutboxEntry>();
    const dead = page(outbox);
    dead.setState({ items: { [A]: { _id: A, title: "c", archived_at: 5 } } } as any);
    dead.getState().unarchive(A);
    await sleep(20);
    expect([...outbox.values()].map((e) => e.action)).toEqual(["unarchive"]);
    const store = page(outbox);
    store.getState().syncItems([{ _id: A, title: "c", archived_at: 5, updated_at: 1 }]);
    const sent: string[] = [];
    store.getState()._setDispatch(async (a: string) => { sent.push(a); return {}; });
    await sleep(40);
    expect(sent).toEqual(["unarchive"]);
    expect(outbox.size).toBe(0);
  });
});
