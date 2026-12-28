import "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { afterEach, expect, it } from "bun:test";
import { enqueueDispatch, loadOutbox, removeDispatch, _reopenForTests } from "../idbCache";
import { action, mutativeMiddleware } from "../mutativeMiddleware";

// ct-121152: the browser can fail to open its storage for a while ("UnknownError:
// Internal error opening backing store for indexedDB.open."). Dexie tries four
// times, remembers the failure and never calls indexedDB.open again, so every
// later save in the window failed even once storage worked. A save made after
// storage is back must reach disk, and so must the one made during the outage.

let failing = false;
let failedOpens = 0;
const flakyIndexedDB = new Proxy(indexedDB, {
  get(target, key) {
    if (key === "open") {
      return (...args: Parameters<typeof indexedDB.open>) => {
        if (!failing) return target.open(...args);
        failedOpens++;
        const request: any = {
          error: new DOMException("Internal error opening backing store for indexedDB.open.", "UnknownError"),
        };
        setTimeout(() => request.onerror?.({ target: request, preventDefault() {}, stopPropagation() {} }), 0);
        return request;
      };
    }
    const value = (target as any)[key];
    return typeof value === "function" ? value.bind(target) : value;
  },
});

const realError = console.error;
let store: any;

afterEach(async () => {
  console.error = realError;
  failing = false;
  store?._clearRuntimeBindings();
  // Whatever state the test left the shared database in, the next file gets a working one.
  await _reopenForTests({ indexedDB, IDBKeyRange });
  for (const row of await loadOutbox()) await removeDispatch(row.id);
});

async function waitFor(cond: () => boolean, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
}

it("saves reach disk again once the browser can open its storage, without a reload", async () => {
  const errors: string[] = [];
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };

  // The window boots while storage cannot be opened.
  failing = true;
  await _reopenForTests({ indexedDB: flakyIndexedDB, IDBKeyRange }).catch(() => {});

  const health: boolean[] = [];
  let state: any;
  store = mutativeMiddleware(
    () => ({
      drafts: {} as Record<string, any>,
      clearDraftFinal: action(function (this: any, id: string) {
        this.drafts[id] = { _id: id };
      }),
    }),
    { retryDelays: [], storageWatchdogMs: 50_000 },
  )((next: any) => { state = next; }, () => state, {});
  state = store;
  store._setOutbox(enqueueDispatch, removeDispatch, loadOutbox);
  store._setStorageHealth((healthy: boolean) => { health.push(healthy); });

  store.clearDraftFinal("during");
  await waitFor(() => health.length > 0);
  // The report as production logged it.
  expect(health).toEqual([false]);
  expect(failedOpens).toBeGreaterThanOrEqual(4);
  expect(errors.join("\n")).toMatch(/durable enqueue for "clearDraftFinal" failed after \d+ms[^]*UnknownError[^]*Internal error opening backing store/);

  failing = false;
  store.clearDraftFinal("after");
  let saved: string[] = [];
  const deadline = Date.now() + 3_000;
  while (saved.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
    saved = (await loadOutbox()).map((row) => row.args[0]);
  }
  expect(saved).toEqual(["during", "after"]);
  expect(health.at(-1)).toBe(true);
});
