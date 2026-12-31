// Another window can hold a write on the saved messages and never finish it. Opening a conversation then asks the
// server after a short wait, and what the disk holds joins later only where nothing newer is on screen.
import "fake-indexeddb/auto";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { afterAll, expect, test } from "bun:test";
import Dexie from "dexie";

const realSetTimeout = globalThis.setTimeout;
afterAll(() => { globalThis.setTimeout = realSetTimeout; });
const { stampCacheOwner } = await import("./fixtures/signedInPrincipal");
const { _reopenForTests } = await import("../idbCache");
await _reopenForTests({ indexedDB, IDBKeyRange });
Dexie.dependencies.indexedDB = indexedDB;
Dexie.dependencies.IDBKeyRange = IDBKeyRange;
await stampCacheOwner();
const { ensureHydrated, useInboxStore } = await import("../inboxStore");
const { DISK_READ_MS } = await import("../lateDisk");

const id = (c: string) => c.repeat(32);
const message = (name: string) => ({ _id: name, role: "user", content: name, timestamp: 10 });
const shown = (c: string) => useInboxStore.getState().messages[id(c)]?.map((m) => m._id);
const until = async (ok: () => boolean) => { for (let i = 0; i < 150 && !ok(); i++) await Bun.sleep(20); };

/** A write on the saved messages that stays open until it is let go, as another window's would. */
async function heldWrite(): Promise<() => void> {
  const db: IDBDatabase = await new Promise((resolve, reject) => { const q = indexedDB.open("codecast-store"); q.onsuccess = () => resolve(q.result as any); q.onerror = () => reject(q.error); });
  const store = db.transaction(["conversationMessages", "conversationUserMessages"], "readwrite").objectStore("conversationMessages");
  let open = true;
  const again = () => { if (open) store.count().onsuccess = again; else db.close(); };
  again();
  return () => { open = false; };
}

test("a conversation whose saved messages another window locks stops waiting for them", { timeout: 20_000 } as any, async () => {
  const seed = new Dexie("codecast-store");
  await seed.open();
  for (const c of ["a", "b", "d"]) await seed.table("conversationMessages").put({ convId: id(c), messages: [message(`disk-${c}`)], pagination: { initialized: true }, latestTimestamp: 10 });

  // A disk that answers is waited for.
  expect(await ensureHydrated(id("d"))).toBe(true);
  expect(shown("d")).toEqual(["disk-d"]);

  const letGo = await heldWrite();
  globalThis.setTimeout = ((fn: any, ms?: number, ...rest: any[]) => realSetTimeout(fn, ms === DISK_READ_MS ? 60 : ms, ...rest)) as any;
  const first = ensureHydrated(id("a"));
  expect(ensureHydrated(id("a"))).toBe(first);
  expect(await Promise.race([first, Bun.sleep(3_000).then(() => "still waiting")])).toBe(false);
  expect(await ensureHydrated(id("b"))).toBe(false);
  // Asked again while the disk is still locked: no second wait and no second read.
  expect(ensureHydrated(id("a"))).toBe(first);

  // The server answered for one of them meanwhile.
  useInboxStore.getState().setMessages(id("a"), [message("server-a")] as any);
  letGo();
  await until(() => !!shown("b"));
  expect(shown("b")).toEqual(["disk-b"]);
  expect(shown("a")).toEqual(["server-a"]);
  expect(await ensureHydrated(id("a"))).toBe(true);
  seed.close();
});
