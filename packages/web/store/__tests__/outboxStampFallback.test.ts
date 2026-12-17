import { installSignedInPrincipal, TEST_PRINCIPAL } from "./fixtures/signedInPrincipal";
import { AUTH_JWT_STORAGE_KEY, issueFakeToken } from "./fixtures/fakeAuthToken";
import { authPrincipal } from "../../lib/authPrincipal";
import { durableAuthStorage } from "../../lib/durableAuthStorage";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { beforeAll, describe, it, expect } from "bun:test";
import { CACHE_SCHEMA_VERSION, enqueueDispatch, loadOutbox, _reopenForTests } from "../idbCache";

// A new outbox row is stamped from the stamp row beside the outbox (engine
// stampOutboxRow, F39). A database at this schema number that lacks the stamp
// store (the number already meant another schema on this origin: two changes
// bumped to the same number) must still take writes and keep its rows. Dexie
// 4 notices the missing stores when it opens and upgrades the database one
// native version past the declared one to add them, so the store is there by
// the first write; the enqueue itself falls back to the scan whenever the open
// database lacks the store (hasStampStore), the path stampOutboxRow's own
// tests cover with no stamp store.

const factory = new IDBFactory();
const entry = (id: string, ts: number) => ({ id, action: "x", args: {}, patches: {}, result: null, ts }) as any;
const raw = (version?: number) => new Promise<IDBDatabase>((resolve, reject) => {
  const req = version === undefined ? factory.open("codecast-store") : factory.open("codecast-store", version);
  req.onupgradeneeded = () => {
    const db = req.result;
    db.createObjectStore("meta", { keyPath: "key" });
    db.createObjectStore("dispatchOutbox", { keyPath: "id" });
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

describe("an outbox whose database lacks the stamp store", () => {
  beforeAll(async () => {
    // The other schema's database, at this build's version (Dexie stores version x10), with an outbox row on disk.
    const other = await raw(CACHE_SCHEMA_VERSION * 10);
    await new Promise<void>((resolve) => {
      const tx = other.transaction("dispatchOutbox", "readwrite");
      tx.objectStore("dispatchOutbox").put(entry("theirs", Date.now() + 50));
      tx.oncomplete = () => resolve();
    });
    other.close();
    await _reopenForTests({ indexedDB: factory, IDBKeyRange });
    installSignedInPrincipal();
    durableAuthStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken(TEST_PRINCIPAL));
    authPrincipal.check();
    await authPrincipal.resolve();
  });

  it("keeps the rows on disk, gains the stamp store, and stamps the write past the row on disk", async () => {
    const theirs = (await loadOutbox()).find((e) => e.id === "theirs")!;
    expect(theirs).toBeDefined();
    // Written as if before the row on disk, so the stamp past it is minted however long the setup took.
    const ts = await enqueueDispatch(entry("mine", theirs.ts - 10));
    expect(ts).toBe(theirs.ts + 1);
    const ts2 = await enqueueDispatch(entry("mine2", theirs.ts - 5));
    expect(ts2).toBe(theirs.ts + 2);
    expect((await loadOutbox()).map((e) => e.id)).toEqual(["theirs", "mine", "mine2"]);
    const after = await raw();
    expect(after.version).toBeGreaterThan(CACHE_SCHEMA_VERSION * 10);
    expect(after.objectStoreNames.contains("dispatchOutboxStamp")).toBe(true);
    after.close();
  });
});
