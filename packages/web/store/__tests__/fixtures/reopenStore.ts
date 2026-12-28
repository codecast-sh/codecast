// The whole inbox store booting while storage cannot be opened. Its own
// process, because the store boots its disk cache as the module loads.
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import "fake-indexeddb/auto";
import "./signedInPrincipal";

(globalThis as any).window = Object.assign(new EventTarget(), { localStorage, location: new URL("http://localhost/inbox") });
const open = indexedDB.open.bind(indexedDB);
let failing = false;
(indexedDB as any).open = (...args: Parameters<typeof open>) => {
  if (!failing) return open(...args);
  const request: any = { error: new DOMException("Internal error opening backing store for indexedDB.open.", "UnknownError") };
  setTimeout(() => request.onerror?.({ target: request, preventDefault() {}, stopPropagation() {} }), 0);
  return request;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, cond: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 500; i++) { if (await cond()) return; await sleep(10); }
  throw new Error(`never happened: ${what}`);
}

const { _reopenForTests, loadCache, writePatchesToIDB } = await import("../../idbCache");
const drafts = async () => (await loadCache(["drafts", "pending", "currentUser"]))?.drafts;

// Yesterday's window left a draft on disk.
await _reopenForTests({ indexedDB, IDBKeyRange });
const yesterday: any = { currentUser: { _id: "userA" }, drafts: { old: { draft_message: "typed yesterday" } } };
writePatchesToIDB(Object.keys(yesterday).map((key) => ({ op: "replace", path: [key], value: yesterday[key] })) as any, yesterday);
await until("the draft on disk", async () => !!(await drafts()));

failing = true;
await _reopenForTests({ indexedDB, IDBKeyRange }).catch(() => {});
const { useInboxStore, whenCacheHydrated, rebootPersistence } = await import("../../inboxStore");
const state = () => useInboxStore.getState() as any;
await whenCacheHydrated();
state().clearDraftFinal("other");
await until("a failed save", () => state().storageDegraded);
const duringOutage = state().storageDegraded;

failing = false;
state().setDraft("new", { draft_message: "typed now" });
state().clearDraftFinal("other");
await until("recovery", () => state().storageDegraded !== duringOutage);
const afterRecovery = state().storageDegraded;
state().setDraft("new", { draft_message: "typed after" });
await sleep(400); // past the 250ms a draft write waits

// Read the disk past the cache module: its own read would count as the reload's.
const raw = await new Promise<IDBDatabase>((resolve, reject) => {
  const request = open("codecast-store");
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
const onDisk = await new Promise<any>((resolve) => {
  const request = raw.transaction("meta").objectStore("meta").get("drafts");
  request.onsuccess = () => resolve(request.result?.value);
});
raw.close();

// A boot reads the disk again, as a reload does.
rebootPersistence();
await whenCacheHydrated();
state().clearDraftFinal("other");
await until("healthy", () => state().storageDegraded === false);
console.log(`RESULT ${JSON.stringify({
  duringOutage, afterRecovery, onDisk,
  afterReload: { draft: state().drafts.old?.draft_message, storage: state().storageDegraded },
})}`);
process.exit(0);
