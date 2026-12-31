// Another window can hold a write on the disk cache and never finish it (a window that stopped running). The app still
// opens, on live data, and what the disk holds joins it once it can be read.
import "fake-indexeddb/auto";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { afterAll, expect, test } from "bun:test";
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

test("a disk another window never lets go of holds the loader for a while, never for good", { timeout: 20_000 } as any, async () => {
  await whenCacheHydrated();
  const db = Dexie.connections.find((d) => d.name === "codecast-store") as any;
  await db.table("sessions").bulkPut([row("a", "On disk"), row("b", "Old title")]);
  await db.meta.put({ key: "lastFocusedConversationId", value: id("a") });
  const letGo = await heldWrite(["meta", "sessions"]);
  useInboxStore.setState({ clientStateInitialized: false, sessions: {}, currentSessionId: null, lastFocusedConversationId: null } as any);
  // The wait is seconds long: only it is shortened.
  globalThis.setTimeout = ((fn: any, ms?: number, ...rest: any[]) => realSetTimeout(fn, ms === 8_000 ? 60 : ms, ...rest)) as any;
  rebootPersistence();
  await Bun.sleep(20);
  expect(st().clientStateInitialized).toBe(false);
  await until(() => st().clientStateInitialized);
  expect(st().clientStateInitialized).toBe(true);
  expect(Object.keys(st().sessions)).toEqual([]);

  // What the server says meanwhile stands, and the view the person is in stays theirs.
  st().syncTable("sessions", [row("b", "New title")], { isDelta: true });
  letGo();
  await whenCacheHydrated();
  expect(st().sessions[id("a")]?.title).toBe("On disk");
  expect(st().sessions[id("b")]?.title).toBe("New title");
  expect(st().currentSessionId).toBeNull();
});
