// Another window can hold a write on the disk cache and never finish it (a window that stopped running). The app still
// opens, on live data, and what the disk holds joins it once it can be read.
import "fake-indexeddb/auto";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { afterAll, beforeEach, expect, test } from "bun:test";
import Dexie from "dexie";

const hadWindow = "window" in globalThis;
if (!hadWindow) (globalThis as any).window = globalThis;
const realSetTimeout = globalThis.setTimeout;
afterAll(() => { globalThis.setTimeout = realSetTimeout; if (!hadWindow) delete (globalThis as any).window; });
const { stampCacheOwner } = await import("./fixtures/signedInPrincipal");
const { _reopenForTests } = await import("../idbCache");
await _reopenForTests({ indexedDB, IDBKeyRange });
Dexie.dependencies.indexedDB = indexedDB;
Dexie.dependencies.IDBKeyRange = IDBKeyRange;
await stampCacheOwner();
const { useInboxStore, rebootPersistence, whenCacheHydrated } = await import("../inboxStore");
const { catchUp } = await import("../../hooks/useSyncChangeFeed");

const st = () => useInboxStore.getState() as any;
const until = async (ok: () => boolean) => { for (let i = 0; i < 150 && !ok(); i++) await Bun.sleep(20); };
const id = (c: string) => c.repeat(32);
const row = (c: string, title: string) => ({ _id: id(c), session_id: id(c), title, user_id: "u_ashot", updated_at: Date.now(), last_message_at: Date.now(), message_count: 3 });

/** A write on `stores` that stays open until it is let go, as another window's would. */
async function heldWrite(stores: string[]): Promise<() => void> {
  const db: IDBDatabase = await new Promise((resolve, reject) => { const q = indexedDB.open("codecast-store"); q.onsuccess = () => resolve(q.result as any); q.onerror = () => reject(q.error); });
  const store = db.transaction(stores, "readwrite").objectStore(stores[0]!);
  let open = true;
  const again = () => { if (open) store.count().onsuccess = again; else db.close(); };
  again();
  return () => { open = false; };
}

const CURSOR = "synclog:v1:user:u_ashot";
const plan = (status: string) => ({ _id: id("c"), title: "Plan", status, updated_at: 1 });
const tab = (name: string, path: string) => ({ id: `tab_${name}`, path, title: path, createdAt: 1 });
let db: any;

beforeEach(async () => {
  globalThis.setTimeout = realSetTimeout;
  await whenCacheHydrated();
  db ??= Dexie.connections.find((d) => d.name === "codecast-store");
  await db.table("sessions").clear();
  await db.table("plans").clear();
});

/** Boots behind a held disk until the app has opened without it. */
async function openWithoutDisk(meta: Record<string, unknown> = {}): Promise<() => Promise<void>> {
  for (const [key, value] of Object.entries(meta)) await db.meta.put({ key, value });
  const letGo = await heldWrite(["meta", "sessions", "plans"]);
  useInboxStore.setState({ clientStateInitialized: false, sessions: {}, plans: {}, tabs: [], recentVisits: [], activeTabId: null, sidePanelSessionId: null, currentSessionId: null, lastFocusedConversationId: null, syncMeta: {}, syncRole: "host" } as any);
  // The wait is seconds long: only it is shortened.
  globalThis.setTimeout = ((fn: any, ms?: number, ...rest: any[]) => realSetTimeout(fn, ms === 8_000 ? 60 : ms, ...rest)) as any;
  rebootPersistence();
  await Bun.sleep(20);
  expect(st().clientStateInitialized).toBe(false);
  await until(() => st().clientStateInitialized);
  expect(st().clientStateInitialized).toBe(true);
  return async () => { letGo(); await whenCacheHydrated(); };
}

/** The server's log at 200, where the plan was finished at 150. `held` keeps a range answer back. */
function serverLog(held?: Promise<void>) {
  const asked: number[] = [];
  return { asked, query: async (_ref: any, args: any) => {
    if (args.from === undefined) return { heads: [{ scope_key: "user:u_ashot", position: 200, floor: 0 }] };
    asked.push(args.from);
    if (held && asked.length === 1) await held;
    return { authorized: true, hasMore: false, nextFrom: 200, actions: args.from < 150 ? [{ position: 150, entity_type: "plans", entity_id: id("c"), op: "upsert", patch: { status: "done" } }] : [] };
  } };
}

test("a disk another window never lets go of holds the loader for a while, never for good", { timeout: 20_000 } as any, async () => {
  await db.table("sessions").bulkPut([row("a", "On disk"), row("b", "Old title")]);
  const diskAnswers = await openWithoutDisk({ lastFocusedConversationId: id("a") });
  expect(Object.keys(st().sessions)).toEqual([]);

  // What the server says meanwhile stands, and the view the person is in stays theirs.
  st().syncTable("sessions", [row("b", "New title")], { isDelta: true });
  await diskAnswers();
  expect(st().sessions[id("a")]?.title).toBe("On disk");
  expect(st().sessions[id("b")]?.title).toBe("New title");
  expect(st().currentSessionId).toBeNull();
});

test("what changed since the disk was written is replayed over the rows that join late", { timeout: 20_000 } as any, async () => {
  await db.table("plans").put(plan("active"));
  const diskAnswers = await openWithoutDisk({ syncMeta: { [CURSOR]: { cursor: 100 } } });
  const server = serverLog();
  await catchUp(server);
  expect(st().syncMeta[CURSOR].cursor).toBe(200);
  expect(server.asked).toEqual([]);

  await diskAnswers();
  expect(st().plans[id("c")].status).toBe("active");
  expect(st().syncLogScopeStamps).toEqual({});
  await catchUp(server);
  expect(server.asked).toEqual([100]);
  expect(st().plans[id("c")].status).toBe("done");
  expect(st().syncMeta[CURSOR].cursor).toBe(200);
});

test("a page still being fetched when the disk joins does not carry the cursor past the gap", { timeout: 20_000 } as any, async () => {
  await db.table("plans").put(plan("active"));
  const diskAnswers = await openWithoutDisk({ syncMeta: { [CURSOR]: { cursor: 100 } } });
  st().recordSyncMeta(CURSOR, { cursor: 160 });
  let answer = () => {};
  const server = serverLog(new Promise<void>((resolve) => { answer = resolve; }));
  const running = catchUp(server);
  await until(() => server.asked.length > 0);
  await diskAnswers();
  answer();
  await running;
  expect(st().syncMeta[CURSOR].cursor).toBe(100);
  await catchUp(server);
  expect(server.asked).toEqual([160, 100]);
  expect(st().plans[id("c")].status).toBe("done");
});

test("the saved tabs and recents join the ones opened meanwhile, and the open tab and panel stay", { timeout: 20_000 } as any, async () => {
  const diskAnswers = await openWithoutDisk({
    tabs: [tab("tasks", "/tasks"), tab("docs", "/docs"), tab("saved", "/plans")], activeTabId: "tab_tasks", sidePanelSessionId: id("a"),
    recentVisits: [{ kind: "page", key: "page:/docs", ts: 1 }, { kind: "page", key: "page:/plans", ts: 1 }],
  });
  useInboxStore.setState({ tabs: [tab("first", "/inbox"), tab("mine", "/plans")], activeTabId: "tab_mine", recentVisits: [{ kind: "page", key: "page:/plans", ts: 2 }] } as any);
  await diskAnswers();
  expect(st().tabs.map((t: any) => t.id)).toEqual(["tab_tasks", "tab_docs", "tab_first", "tab_mine"]);
  expect(st().activeTabId).toBe("tab_mine");
  expect(st().sidePanelSessionId).toBeNull();
  expect(st().recentVisits.map((v: any) => [v.key, v.ts])).toEqual([["page:/plans", 2], ["page:/docs", 1]]);
});

test("a window that follows another takes no shared rows or marks from its own late disk", { timeout: 20_000 } as any, async () => {
  await db.table("plans").put(plan("active"));
  const diskAnswers = await openWithoutDisk({ syncMeta: { [CURSOR]: { cursor: 100 } }, tabs: [tab("tasks", "/tasks")], activeTabId: "tab_tasks" });
  useInboxStore.setState({ syncRole: "follower", syncMeta: { [CURSOR]: { cursor: 200 } } } as any);
  await diskAnswers();
  expect(st().plans[id("c")]).toBeUndefined();
  expect(st().syncMeta[CURSOR].cursor).toBe(200);
  expect(st().tabs.map((t: any) => t.id)).toEqual(["tab_tasks"]);
  expect(st().activeTabId).toBe("tab_tasks");
});
