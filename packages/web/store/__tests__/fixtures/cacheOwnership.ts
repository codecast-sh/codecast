// One boot of the web cache per process, driven by SCENARIO: seeds the disk
// the way a previous run left it and a token the way the browser holds it,
// then boots hydration through the real loadCache and reports what a window
// would see. Module singletons (the Dexie instance, the ownership memo, the
// principal tracker) are why each scenario is its own process.
import { expect } from "bun:test";
import "fake-indexeddb/auto";

const { AUTH_JWT_STORAGE_KEY, issueFakeToken: issue, mapStorage } = await import("./fakeAuthToken");
const local = mapStorage();
(globalThis as any).localStorage = local;

const { default: Dexie } = await import("dexie");
const { COLLECTION_INDEXES } = await import("../../clientSyncRegistry");

const scenario = process.env.SCENARIO!;
// The token the browser holds when the cache module boots: in localStorage
// for every scenario but the two that leave it empty.
if (scenario === "unparsable-token-at-boot") local.setItem(AUTH_JWT_STORAGE_KEY, "not.a.jwt");
else if (!["signed-out-residue", "durable-only-token", "durable-read-fails", "durable-token-unparsable"].includes(scenario)) local.setItem(AUTH_JWT_STORAGE_KEY, issue("userA"));
// Booting the cache module also boots the principal tracker, which reads the
// token above the way a real window does at module load. The database opens
// lazily, so the seed below still lands first.
// The durable token store cannot be opened (quota, a blocked upgrade, private
// mode): every open of codecast-auth fails. Whether a token exists is unknown.
if (scenario === "durable-read-fails") {
  const open = indexedDB.open.bind(indexedDB);
  (indexedDB as any).open = (name: string, version?: number) => {
    if (name === "codecast-auth") throw new Error("IndexedDB open failed");
    return version === undefined ? open(name) : open(name, version);
  };
}
const cache = await import("../../idbCache");
const { CACHE_SCHEMA_VERSION, loadCache, loadOutbox, _cacheOwnerForTests, enqueueDispatch, writePatchesToIDB } = cache;
const { readCacheEvents } = await import("../../cacheEvents");
const ROW = { _id: "a".repeat(32), session_id: "sess", updated_at: Date.now(), title: "cached row" };

// Seed the disk BEFORE the cache module boots, with the schema it expects.
// `stamp`: the owner stamp row (null writes the signed-out tombstone).
async function seed(opts: { owner?: string | null; stamp?: string | null; rows?: boolean; outbox?: boolean; pendingFor?: string }) {
  const db = new Dexie("codecast-store");
  db.version(CACHE_SCHEMA_VERSION).stores({ ...COLLECTION_INDEXES, meta: "key", conversationMessages: "convId, latestTimestamp", conversationUserMessages: "convId", dispatchOutbox: "id" });
  await db.open();
  if (opts.owner !== undefined) await db.table("meta").put({ key: "currentUser", value: opts.owner ? { _id: opts.owner, email: "x@y" } : null });
  if (opts.stamp !== undefined) await db.table("meta").put({ key: "cacheOwner", value: { principal: opts.stamp, at: 1, reason: "seed" } });
  if (opts.rows) {
    await db.table("sessions").put(ROW);
    await db.table("meta").put({ key: "clientState", value: { ui: { theme: "dark" } } });
  }
  if (opts.outbox) await db.table("dispatchOutbox").put({ id: "o1", action: "x", args: [], patches: [], result: null, ts: 1 });
  if (opts.pendingFor) {
    await db.table("meta").put({ key: `pendingInput:v1:${opts.pendingFor}:m1`, value: { id: "m1", conversationId: "c1", message: { _id: "m1", role: "user", content: "typed but unsent", timestamp: 1 }, stamps: {} } });
  }
  db.close();
}
async function seedDurableToken(principalId: string, raw?: string) {
  const req = indexedDB.open("codecast-auth", 1);
  await new Promise<void>((resolve, reject) => {
    req.onupgradeneeded = () => req.result.createObjectStore("tokens");
    req.onsuccess = () => {
      const tx = req.result.transaction("tokens", "readwrite");
      tx.objectStore("tokens").put(raw ?? issue(principalId), AUTH_JWT_STORAGE_KEY);
      tx.oncomplete = () => { req.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
    req.onerror = () => reject(req.error);
  });
}
// Meta rows are counted without the owner stamp, which ownerStamp() reads.
async function diskRows() {
  const db = new Dexie("codecast-store");
  // A purged cache is a deleted database, which is the strongest "zero rows".
  if (!(await Dexie.exists("codecast-store"))) return { sessions: 0, meta: 0, outbox: 0 };
  await db.open();
  const has = (name: string) => db.tables.some((t) => t.name === name);
  const out = {
    sessions: has("sessions") ? await db.table("sessions").count() : 0,
    meta: has("meta") ? await db.table("meta").filter((row: any) => row.key !== "cacheOwner").count() : 0,
    outbox: has("dispatchOutbox") ? await db.table("dispatchOutbox").count() : 0,
  };
  db.close();
  return out;
}
// The stamp's principal: undefined with no stamp row, null for the tombstone.
async function ownerStamp(): Promise<string | null | undefined> {
  if (!(await Dexie.exists("codecast-store"))) return undefined;
  const db = new Dexie("codecast-store");
  await db.open();
  const row = db.tables.some((t) => t.name === "meta") ? await db.table("meta").get("cacheOwner") : undefined;
  db.close();
  return row === undefined ? undefined : row.value?.principal ?? null;
}
// Undoes the read failure a scenario injected, for its later checks.
let restoreReads: (() => void) | null = null;
const purges = () => readCacheEvents().filter((e) => e.kind === "purge").map((e) => e.detail.reason);

if (scenario === "fresh") {
  // nothing on disk
} else if (scenario === "known-owner") {
  await seed({ owner: "userA", rows: true, outbox: true });
} else if (scenario === "legacy-unknown-owner") {
  await seed({ rows: true, outbox: true });
} else if (scenario === "foreign-owner") {
  await seed({ owner: "userB", rows: true, outbox: true });
} else if (scenario === "signed-out-residue") {
  await seed({ owner: "userA", rows: true, outbox: true });
} else if (scenario === "durable-only-token") {
  await seed({ owner: "userA", rows: true });
  await seedDurableToken("userA");
} else if (scenario === "write-guard-race") {
  await seed({ owner: "userA", rows: true });
} else if (scenario === "unparsable-token-at-boot" || scenario === "unparsable-token-in-session") {
  await seed({ owner: "userA", rows: true, outbox: true });
} else if (scenario === "caller-a-disk-b") {
  // The caller believes user A is signed in (token A too), but the disk
  // belongs to B. The caller's belief must not unlock B's rows.
  await seed({ owner: "userB", rows: true, outbox: true, pendingFor: "userA" });
} else if (scenario === "durable-token-unparsable") {
  // localStorage empty, the durable tier holds a token that does not parse.
  await seed({ owner: "userA", rows: true, outbox: true, pendingFor: "userA" });
  await seedDurableToken("userA", "not.a.jwt");
} else if (scenario === "durable-read-fails") {
  await seed({ owner: "userA", rows: true, outbox: true, pendingFor: "userA" });
} else if (scenario === "stamp-names-principal") {
  // The user row is gone (a store the browser lost and recovered in part),
  // but the stamp still names the signed-in account: the cache is theirs.
  await seed({ stamp: "userA", rows: true, outbox: true });
} else if (scenario === "stamp-names-another") {
  await seed({ stamp: "userB", rows: true, outbox: true, pendingFor: "userA" });
} else if (scenario === "signed-out-tombstone-residue") {
  // A sibling re-persisted rows after the sign-out purge stamped the
  // tombstone: they belong to the account that left.
  await seed({ stamp: null, rows: true, outbox: true });
} else if (scenario === "owner-read-fails") {
  // A healthy cache whose owner rows cannot be read on this boot.
  await seed({ owner: "userA", stamp: "userA", rows: true, outbox: true });
  const proto = (globalThis as any).IDBObjectStore.prototype;
  const get = proto.get;
  proto.get = function (this: any, key: unknown) {
    if (key === "cacheOwner" || key === "currentUser") throw new DOMException("simulated read failure", "UnknownError");
    return get.call(this, key);
  };
  restoreReads = () => { proto.get = get; };
} else if (scenario === "pending-without-owner-row") {
  // A's typed message is on disk, keyed by owner; the user row has not
  // committed yet (a read right after sign-in). No purge, pending served.
  await seed({ pendingFor: "userA" });
} else {
  throw new Error(`unknown scenario ${scenario}`);
}

const hydrated = scenario === "caller-a-disk-b"
  ? await loadCache(["sessions", "clientState", "currentUser", "pendingMessages"], { currentUser: { _id: "userA" } })
  : scenario === "pending-without-owner-row"
    ? await loadCache(["sessions", "pendingMessages"])
    : await loadCache(["sessions", "clientState", "currentUser"]);
const owner = _cacheOwnerForTests();
const outbox = await loadOutbox();

switch (scenario) {
  case "fresh":
    expect(hydrated).toBeNull();
    expect(owner).toBe("userA");
    expect(await diskRows()).toEqual({ sessions: 0, meta: 0, outbox: 0 });
    // A fresh disk is stamped for the signed-in account, and nothing purged.
    expect(await ownerStamp()).toBe("userA");
    expect(purges()).toEqual([]);
    // Writes for the signed-in account land.
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: { [ROW._id]: ROW } }] as any, { sessions: { [ROW._id]: ROW }, pending: {} });
    await new Promise((r) => setTimeout(r, 20));
    expect((await diskRows()).sessions).toBe(1);
    break;
  case "known-owner":
    // The offline boot: the cache renders, and the parked write survives.
    expect(hydrated?.sessions?.[ROW._id]?.title).toBe("cached row");
    expect(hydrated?.clientState?.ui?.theme).toBe("dark");
    expect(owner).toBe("userA");
    expect(outbox.map((o) => o.id)).toEqual(["o1"]);
    expect((await diskRows()).sessions).toBe(1);
    // Confirmed through the user row, the owner is stamped for later boots.
    expect(await ownerStamp()).toBe("userA");
    expect(purges()).toEqual([]);
    break;
  case "legacy-unknown-owner":
  case "foreign-owner":
  case "stamp-names-another":
  case "signed-out-tombstone-residue": {
    // Rows nobody can show the signed-in account owns, with an outbox that
    // must never be replayed as that account: purged, with the reason.
    expect(hydrated?.sessions).toBeUndefined();
    expect(owner).toBe("userA");
    expect(outbox).toEqual([]);
    const keptPending = scenario === "stamp-names-another" ? 1 : 0;
    expect(await diskRows()).toEqual({ sessions: 0, meta: keptPending, outbox: 0 });
    expect(purges()).toEqual([{
      "legacy-unknown-owner": "no-owner-recorded",
      "foreign-owner": "another-owner",
      "stamp-names-another": "another-owner",
      "signed-out-tombstone-residue": "signed-out-residue",
    }[scenario]]);
    // The emptied disk is stamped for the account it was purged for.
    expect(await ownerStamp()).toBe("userA");
    // The window keeps running for the signed-in account: its writes land
    // in the purged (reopened) database.
    await enqueueDispatch({ id: "o2", action: "x", args: [], patches: [], result: null, ts: 2 });
    expect((await loadOutbox()).map((o) => o.id)).toEqual(["o2"]);
    // The next window to boot reads the stamp, serves, and purges nothing.
    await loadCache(["sessions"]);
    expect(_cacheOwnerForTests()).toBe("userA");
    expect(purges()).toHaveLength(1);
    expect((await loadOutbox()).map((o) => o.id)).toEqual(["o2"]);
    break;
  }
  case "stamp-names-principal":
    expect(hydrated?.sessions?.[ROW._id]?.title).toBe("cached row");
    expect(owner).toBe("userA");
    expect(outbox.map((o) => o.id)).toEqual(["o1"]);
    expect(purges()).toEqual([]);
    break;
  case "owner-read-fails": {
    // Nothing can be shown to be the account's, so nothing is served; a read
    // error proves nothing about another owner, so nothing is purged.
    expect(hydrated).toBeNull();
    expect(purges()).toEqual([]);
    expect(readCacheEvents().some((e) => e.kind === "ownership-unreadable")).toBe(true);
    restoreReads?.();
    expect(await diskRows()).toEqual({ sessions: 1, meta: 2, outbox: 1 });
    // Once reads work again the same cache is served whole.
    expect((await loadCache(["sessions"]))?.sessions?.[ROW._id]?.title).toBe("cached row");
    expect(_cacheOwnerForTests()).toBe("userA");
    break;
  }
  case "signed-out-residue":
    expect(hydrated).toBeNull();
    expect(owner).toBeNull();
    expect(outbox).toEqual([]);
    // Nobody here signed out: what the one owner had not sent is filed for
    // their next sign-in, and everything else is gone.
    expect(await diskRows()).toEqual({ sessions: 0, meta: 1, outbox: 0 });
    // The stamp still marks any later residue.
    expect(purges()).toEqual(["another-owner"]);
    expect(await ownerStamp()).toBeNull();
    // Nobody is signed in: nothing may be written either.
    await enqueueDispatch({ id: "o2", action: "x", args: [], patches: [], result: null, ts: 2 });
    expect((await diskRows()).outbox).toBe(0);
    break;
  case "durable-only-token":
    // localStorage was wiped; the durable tier still names the owner.
    expect(hydrated?.sessions?.[ROW._id]?.title).toBe("cached row");
    expect(owner).toBe("userA");
    break;
  case "caller-a-disk-b": {
    // B's rows are never served and are purged; A's own pending input is the
    // only thing that survives, and it is what the read returns.
    expect(hydrated?.sessions).toBeUndefined();
    expect(hydrated?.pendingMessages?.c1?.[0]?.content).toBe("typed but unsent");
    expect(owner).toBe("userA");
    expect(outbox).toEqual([]);
    const d = await diskRows();
    expect(d.sessions).toBe(0);
    expect(d.outbox).toBe(0);
    expect(d.meta).toBe(1);
    break;
  }
  case "durable-token-unparsable":
  case "durable-read-fails":
    // Nothing can be named, so nothing is served; nothing is purged either.
    expect(hydrated).toBeNull();
    expect(owner).toBeNull();
    expect(await diskRows()).toEqual({ sessions: 1, meta: 3, outbox: 1 });
    break;
  case "pending-without-owner-row":
    expect(hydrated?.sessions).toBeUndefined();
    expect(hydrated?.pendingMessages?.c1?.[0]?.content).toBe("typed but unsent");
    expect(owner).toBe("userA");
    expect(await diskRows()).toEqual({ sessions: 0, meta: 1, outbox: 0 });
    break;
  case "unparsable-token-at-boot":
    // A token is stored but does not parse. That is not a logout: nothing is
    // served (nobody can be named) and nothing is purged (the cache, its
    // outbox and pending input stay for whoever the token turns out to be).
    expect(hydrated).toBeNull();
    expect(owner).toBeNull();
    expect((await diskRows())).toEqual({ sessions: 1, meta: 2, outbox: 1 });
    break;
  case "unparsable-token-in-session": {
    expect(hydrated?.sessions?.[ROW._id]?.title).toBe("cached row");
    // The token turns unparsable under a signed-in window (a rotation wrote a
    // shape the parser does not know). The window keeps acting as userA:
    // writes still land and the cache is still theirs.
    local.setItem(AUTH_JWT_STORAGE_KEY, "not.a.jwt");
    await enqueueDispatch({ id: "o2", action: "x", args: [], patches: [], result: null, ts: 2 });
    expect((await loadOutbox()).map((o) => o.id)).toEqual(["o1", "o2"]);
    expect((await loadCache(["sessions"]))?.sessions?.[ROW._id]?.title).toBe("cached row");
    expect((await diskRows()).sessions).toBe(1);
    break;
  }
  case "write-guard-race": {
    expect(hydrated?.sessions?.[ROW._id]?.title).toBe("cached row");
    // A sibling signed in as someone else; this window's storage event has not
    // arrived yet. The stored JWT already names userB, so writes must refuse.
    local.setItem(AUTH_JWT_STORAGE_KEY, issue("userB"));
    await enqueueDispatch({ id: "o2", action: "x", args: [], patches: [], result: null, ts: 2 });
    const next = { [ROW._id]: { ...ROW, title: "changed" } };
    writePatchesToIDB([{ op: "replace", path: ["sessions"], value: next }] as any, { sessions: next, pending: {} });
    await new Promise((r) => setTimeout(r, 20));
    const db = new Dexie("codecast-store");
    await db.open();
    expect((await db.table("sessions").get(ROW._id))?.title).toBe("cached row");
    expect(await db.table("dispatchOutbox").count()).toBe(0);
    db.close();
    // And once the token names the owner again, writes resume.
    local.setItem(AUTH_JWT_STORAGE_KEY, issue("userA"));
    await enqueueDispatch({ id: "o3", action: "x", args: [], patches: [], result: null, ts: 3 });
    expect((await loadOutbox()).map((o) => o.id)).toEqual(["o3"]);
    break;
  }
}
console.log(`${scenario} verified`);
