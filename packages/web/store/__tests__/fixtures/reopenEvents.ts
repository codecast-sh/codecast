// One window (the database's event hooks are only wired when there is one)
// whose storage never opens: what its failed reopens leave in the cache event
// record. Its own process, because `window` is read as the cache module loads.
import "fake-indexeddb/auto";
import "./signedInPrincipal";

(globalThis as any).window = Object.assign(new EventTarget(), { localStorage });
indexedDB.open = () => {
  const request: any = { error: new DOMException("Internal error opening backing store for indexedDB.open.", "UnknownError") };
  setTimeout(() => request.onerror?.({ target: request, preventDefault() {}, stopPropagation() {} }), 0);
  return request;
};
const { enqueueDispatch } = await import("../../idbCache");
const { readCacheEvents } = await import("../../cacheEvents");

const counts: number[] = [];
for (let i = 0; i < 4; i++) {
  await Promise.resolve(enqueueDispatch({ id: `o${i}`, action: "x", args: [], patches: [], result: null, ts: i })).catch(() => {});
  counts.push(readCacheEvents().filter((event) => event.kind === "db-closed").length);
}
console.log(`closes ${counts.join(",")}`);
