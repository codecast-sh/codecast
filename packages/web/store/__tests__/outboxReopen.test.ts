import { installSignedInPrincipal } from "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { afterEach, beforeEach, expect, it } from "bun:test";
import Dexie from "dexie";
import { enqueueDispatch, ensureCacheOwnership, flushLivenessWrites, loadCache, loadOutbox, purgeLocalCache, removeDispatch, savedDraftsUnread, writePatchesToIDB, _reopenForTests } from "../idbCache";
import { action, mutativeMiddleware } from "../mutativeMiddleware";

// ct-121152: what a save may do once Dexie has given up on an open that failed
// (outboxOpenRecovery.test.ts shows the recovery itself). A long outage loses
// nothing, an endless one stays cheap and reported, and a reopen never brings
// back rows a purge was meant to destroy or serves another account's.

let failing = false;
let openDelayMs = 0;
let onOpened: (() => void) | null = null;
let opens = 0;
let deletes = 0;
const failure = () => {
  const request: any = { error: new DOMException("Internal error opening backing store for indexedDB.open.", "UnknownError") };
  setTimeout(() => request.onerror?.({ target: request, preventDefault() {}, stopPropagation() {} }), 0);
  return request;
};
/** A working open whose success arrives late, as on a loaded machine. */
const slowOpen = (...args: Parameters<typeof indexedDB.open>) => {
  const request: any = {};
  const real = indexedDB.open(...args);
  real.onupgradeneeded = (ev) => { request.result = real.result; request.transaction = real.transaction; request.onupgradeneeded?.(ev); };
  real.onsuccess = (ev) => setTimeout(() => { request.result = real.result; request.onsuccess?.(ev); onOpened?.(); }, openDelayMs);
  return request;
};
const flakyIndexedDB = new Proxy(indexedDB, {
  get(target, key) {
    if (key === "open") return (...args: Parameters<typeof indexedDB.open>) => { opens++; return failing ? failure() : openDelayMs ? slowOpen(...args) : target.open(...args); };
    if (key === "deleteDatabase") return (name: string) => { deletes++; return failing ? failure() : target.deleteDatabase(name); };
    const value = (target as any)[key];
    return typeof value === "function" ? value.bind(target) : value;
  },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await sleep(5);
  }
}

const realError = console.error;
const realSetTimeout = globalThis.setTimeout;
const stores: any[] = [];
let errors: string[] = [];

beforeEach(async () => {
  failing = false;
  await _reopenForTests({ indexedDB: flakyIndexedDB, IDBKeyRange });
  await purgeLocalCache();
  errors = [];
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
});

afterEach(async () => {
  for (const store of stores.splice(0)) store._clearRuntimeBindings();
  globalThis.setTimeout = realSetTimeout;
  console.error = realError;
  failing = false;
  openDelayMs = 0;
  onOpened = null;
  installSignedInPrincipal();
  await _reopenForTests({ indexedDB, IDBKeyRange });
  await ensureCacheOwnership(); // binds the window back to the first account
  for (const row of await loadOutbox()) await removeDispatch(row.id);
});

/** The window as it stands after its first open failed. */
async function bootWithoutStorage() {
  failing = true;
  await _reopenForTests({ indexedDB: flakyIndexedDB, IDBKeyRange }).catch(() => {});
  opens = 0;
}

function makeStore() {
  const health: boolean[] = [];
  let state: any;
  const write = (field: string) => action(function (this: any, id: string) { this.drafts[id] = { _id: id, field }; });
  const store: any = mutativeMiddleware(
    () => ({ drafts: {} as Record<string, any>, clearDraftFinal: write("a"), createSession: write("b"), setDraft: write("c") }),
    { retryDelays: [], storageWatchdogMs: 50_000 },
  )((next: any) => { state = next; }, () => state, {});
  state = store;
  stores.push(store);
  store._setOutbox(enqueueDispatch, removeDispatch, loadOutbox);
  store._setStorageHealth((healthy: boolean) => { health.push(healthy); });
  return { store, health };
}

const entry = (id: string, ts = 1) => ({ id, action: "clearDraftFinal", args: [id], patches: {}, result: null, ts }) as any;
const savedArgs = async () => (await loadOutbox()).map((row) => row.args[0]);
async function onDisk<T>(table: string, use: (table: Dexie.Table<any, string>) => PromiseLike<T>): Promise<T> {
  const raw = new Dexie("codecast-store", { indexedDB, IDBKeyRange });
  await raw.open();
  try { return await use(raw.table(table)); } finally { raw.close(); }
}

/** Runs the engine's timed retries (250ms to 60s) in milliseconds. */
function shortenRetries() {
  globalThis.setTimeout = ((fn: any, ms?: number, ...rest: any[]) =>
    realSetTimeout(fn, [250, 1000, 4000, 15000, 60000].includes(ms ?? 0) ? 2 : ms, ...rest)) as any;
}
/** Waits until nothing has tried to open the database for a while. */
async function untilNoMoreOpens() {
  let seen = -1;
  while (seen !== opens) { seen = opens; await sleep(80); }
}

it("saves every action of a long outage, in order, once one save gets through", async () => {
  await bootWithoutStorage();
  shortenRetries();
  const { store, health } = makeStore();
  store.clearDraftFinal("one");
  store.createSession("two");
  store.setDraft("three");
  await untilNoMoreOpens();
  expect(errors.filter((line) => line.includes("durable enqueue")).length).toBe(18); // three saves, each tried once and retried five times
  expect(health.at(-1)).toBe(false);

  failing = false;
  await sleep(50);
  expect(await savedArgs()).toEqual([]); // the retries are used up: only a new save reopens
  store.clearDraftFinal("four");
  await waitFor(async () => (await loadOutbox()).length >= 4);
  await sleep(50);
  expect(await savedArgs()).toEqual(["one", "two", "three", "four"]);
  expect(health.at(-1)).toBe(true);

  // The rest of the cache is back too, but not the sync cursors: rows that
  // arrived during the outage never reached disk, and a cursor past them would
  // keep the next boot from asking for them again.
  const state = { tasks: { t1: { _id: "t1", title: "kept" } }, syncMeta: { log: { cursor: 9 } }, pending: {} };
  writePatchesToIDB([{ op: "add", path: ["tasks", "t1"], value: state.tasks.t1 }, { op: "replace", path: ["syncMeta", "log"], value: state.syncMeta.log }] as any, state);
  flushLivenessWrites();
  await waitFor(async () => !!(await onDisk("tasks", (t) => t.get("t1"))));
  expect(await onDisk("meta", (t) => t.get("syncMeta"))).toBeUndefined();
});

it("reports an outage that does not end, still delivers, and opens only when something is saved", async () => {
  await bootWithoutStorage();
  shortenRetries();
  const { store, health } = makeStore();
  const sent: string[] = [];
  store._setDispatch(async (name: string) => { sent.push(name); return {}; });
  store.clearDraftFinal("delivered");
  await waitFor(() => health.length > 0 && sent.length > 0);
  expect(sent).toEqual(["clearDraftFinal"]);
  expect(health).toEqual([false]);
  expect(errors.join("\n")).toMatch(/durable enqueue for "clearDraftFinal" failed after \d+ms/);

  await untilNoMoreOpens();
  const attempts = errors.filter((line) => line.includes("durable enqueue")).length;
  expect(opens).toBe(attempts); // one open per save attempt

  // Nothing opens the database on its own.
  const idle = opens;
  await sleep(150);
  expect(opens).toBe(idle);

  // The acknowledged write stays gone after storage returns.
  failing = false;
  await enqueueDispatch(entry("later"));
  await sleep(50);
  expect(await savedArgs()).toEqual(["later"]);
});

it("saves made together share one reopen and cancel none in progress", async () => {
  await bootWithoutStorage();
  failing = false;
  const first = ["a", "b", "c"].map((id, i) => enqueueDispatch(entry(id, i + 1)));
  await Promise.resolve();
  const second = enqueueDispatch(entry("d", 4));
  await Promise.all([...first, second]);
  expect(opens).toBe(1);
  expect((await loadOutbox()).map((row) => row.id)).toEqual(["a", "b", "c", "d"]);
  expect(deletes).toBeGreaterThan(0); // the purge in beforeEach
  const purges = deletes;
  await enqueueDispatch(entry("e", 5));
  expect([opens, deletes]).toEqual([1, purges]); // a healthy save opens and deletes nothing
});

it("brings back no row from before a purge", async () => {
  await enqueueDispatch(entry("old"));
  // Storage fails under the purge: the rows are still on disk, so no save may
  // reopen the database onto them.
  failing = true;
  await purgeLocalCache().catch(() => {});
  failing = false;
  opens = 0;
  await expect(Promise.resolve(enqueueDispatch(entry("new", 2)))).rejects.toBeDefined();
  expect(opens).toBe(0);
  expect(await loadOutbox()).toEqual([]);

  // The next purge finishes the job, and saves land again.
  await purgeLocalCache();
  await enqueueDispatch(entry("new", 2));
  expect((await loadOutbox()).map((row) => row.id)).toEqual(["new"]);
});

it("destroys another account's rows before it saves or reads the outbox", async () => {
  await enqueueDispatch(entry("theirs"));
  await onDisk("meta", (t) => t.put({ key: "currentUser", value: { _id: "userB" } }));
  await bootWithoutStorage();
  failing = false;
  const saving = enqueueDispatch(entry("mine", 2));
  expect((await loadOutbox()).map((row) => row.id)).not.toContain("theirs");
  await saving;
  expect((await loadOutbox()).map((row) => row.id)).toEqual(["mine"]);
});

it("a save waiting for the reopen is not written once a purge has begun, whenever it began", async () => {
  for (const delay of [null, 0, 1, 2, 3, 5, 10, 20]) {
    await bootWithoutStorage();
    failing = false;
    openDelayMs = 6;
    const saving = enqueueDispatch(entry("old"));
    if (delay !== null) await sleep(delay);
    await purgeLocalCache();
    await saving; // settled, not refused: a refusal would make the engine save it again
    expect(await savedArgs(), `purged ${delay}ms after the save`).toEqual([]);
    await enqueueDispatch(entry("new", 2));
    expect(await savedArgs()).toEqual(["new"]);
    openDelayMs = 0;
    await purgeLocalCache();
  }
});

it("a save waiting for the reopen never lands in the next account's cache", async () => {
  for (const turns of [0, 1, 2, 4, 8, 16, 32, 64]) {
    installSignedInPrincipal("userA");
    await ensureCacheOwnership(); // the last round left the window bound to userB
    await bootWithoutStorage();
    failing = false;
    openDelayMs = 5;
    // The account changes just after the reopen succeeds, a few promise turns
    // later each time: the save is then waiting for the ownership check.
    const switched = new Promise<void>((resolve, reject) => {
      onOpened = () => {
        onOpened = null;
        void (async () => {
          for (let i = 0; i < turns; i++) await null;
          // The next account's boot and the purge start together (principalBoundary.ts).
          installSignedInPrincipal("userB");
          await Promise.all([loadCache(), purgeLocalCache()]);
        })().then(resolve, reject);
      };
    });
    await Promise.all([enqueueDispatch(entry("theirs")), switched]);
    expect(await savedArgs(), `switched ${turns} turns after the open`).toEqual([]);
    await enqueueDispatch(entry("mine", 2));
    expect(await savedArgs()).toEqual(["mine"]);
    openDelayMs = 0;
    await purgeLocalCache();
  }
});

it("a save whose reopen fails under a purge is dropped, so the engine never saves it again", async () => {
  await bootWithoutStorage();
  const saving = enqueueDispatch(entry("old"));
  await purgeLocalCache().catch(() => {});
  await saving; // a refusal here is what the engine retries
  failing = false;
  await purgeLocalCache();
  expect(await savedArgs()).toEqual([]);
});

it("an account change alone drops the waiting save, before any purge", async () => {
  await bootWithoutStorage();
  failing = false;
  const saving = enqueueDispatch(entry("theirs"));
  installSignedInPrincipal("userB");
  await saving;
  expect(await savedArgs()).toEqual([]);
});

// What only this device holds: a typed draft, a review note, and the lock on an unsent change.
const typed = (id: string) => ({
  drafts: { [id]: `draft ${id}` },
  reviewComments: { [id]: [{ note: `note ${id}` }] },
  pending: { [`tasks:${id}:title`]: { type: "field", value: id, ts: 1 } },
  currentUser: { _id: "userA" },
}) as Record<string, any>;
const typedKeys = ["drafts", "reviewComments", "pending"];
const write = (state: Record<string, any>) =>
  writePatchesToIDB(Object.keys(state).map((key) => ({ op: "replace", path: [key], value: state[key] })) as any, state);
const typedOnDisk = () => onDisk("meta", async (t) => Object.fromEntries((await t.bulkGet(typedKeys)).map((row, i) => [typedKeys[i], row?.value])));
const pick = (state: Record<string, any>) => Object.fromEntries(typedKeys.map((key) => [key, state[key]]));

it("a window that could not read the disk at boot never writes over what it did not read", async () => {
  const before = typed("yesterday");
  write(before);
  await waitFor(async () => !!(await typedOnDisk()).drafts);

  await bootWithoutStorage();
  expect(await loadCache(["drafts", "reviewComments", "pending", "currentUser"])).toBeNull();
  // Storage is back before the boot's later reads: they wait for the locks too.
  failing = false;
  await enqueueDispatch(entry("now"));
  expect(await loadCache(["recentProjects"])).toBeNull();
  write({ ...typed("today"), recentProjects: ["today"] });
  await sleep(400); // past the 250ms a meta write waits
  expect(await savedArgs()).toEqual(["now"]);
  expect(await typedOnDisk()).toEqual(pick(before));
  expect(await onDisk("meta", (t) => t.get("recentProjects"))).toBeUndefined();
  expect(savedDraftsUnread()).toBe(true);

  // The next boot reads them, and that window writes as usual.
  expect(await loadCache()).toMatchObject(pick(before));
  expect(savedDraftsUnread()).toBe(false);
  write(typed("today"));
  await waitFor(async () => !!(await typedOnDisk()).drafts?.today);
  expect(await typedOnDisk()).toEqual(pick(typed("today")));
});

it("a window that read the disk before the outage goes on saving drafts and notes after it", async () => {
  write(typed("yesterday"));
  await waitFor(async () => !!(await typedOnDisk()).drafts);
  expect(await loadCache()).toMatchObject(pick(typed("yesterday")));
  await bootWithoutStorage();
  failing = false;
  await enqueueDispatch(entry("now"));
  write(typed("today"));
  await waitFor(async () => !!(await typedOnDisk()).drafts?.today);
  expect(await typedOnDisk()).toEqual(pick(typed("today")));
  expect(savedDraftsUnread()).toBe(false);
});

it("asks for the reload only when drafts or notes went unread", async () => {
  write(typed("yesterday"));
  await waitFor(async () => !!(await typedOnDisk()).drafts);
  expect(await loadCache(["drafts", "reviewComments", "pending", "currentUser"])).toMatchObject(pick(typed("yesterday")));
  // Storage fails between the boot's first read and its later ones.
  await bootWithoutStorage();
  expect(await loadCache(["favorites"])).toBeNull();
  failing = false;
  await enqueueDispatch(entry("now"));
  write({ ...typed("today"), favorites: ["today"] });
  await waitFor(async () => !!(await typedOnDisk()).drafts?.today);
  expect(savedDraftsUnread()).toBe(false);
  await sleep(300); // past the 250ms a meta write waits
  expect(await onDisk("meta", (t) => t.get("favorites"))).toBeUndefined();
});

it("the real store keeps yesterday's draft through an outage at boot, asks for a reload, and gets it back", () => {
  const result = Bun.spawnSync([process.execPath, `${import.meta.dir}/fixtures/reopenStore.ts`], { stdout: "pipe", stderr: "pipe", timeout: 50_000 });
  const out = new TextDecoder().decode(result.stdout);
  expect(out, new TextDecoder().decode(result.stderr)).toContain("RESULT ");
  expect(JSON.parse(out.split("RESULT ")[1].split("\n")[0])).toEqual({
    duringOutage: "stalled",
    afterRecovery: "unread",
    onDisk: { old: { draft_message: "typed yesterday" } },
    afterReload: { draft: "typed yesterday", storage: false },
  });
}, 60_000);

it("records the first failed open, not every reopen that fails after it", () => {
  // Each record is also a server report, and the record keeps only the last 50.
  const result = Bun.spawnSync([process.execPath, `${import.meta.dir}/fixtures/reopenEvents.ts`], { stdout: "pipe", stderr: "pipe", timeout: 20_000 });
  expect(new TextDecoder().decode(result.stdout), new TextDecoder().decode(result.stderr)).toContain("closes 1,1,1,1");
}, 25_000);
