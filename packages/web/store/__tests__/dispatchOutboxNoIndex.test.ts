import { installSignedInPrincipal, TEST_PRINCIPAL } from "./fixtures/signedInPrincipal";
import { AUTH_JWT_STORAGE_KEY, issueFakeToken } from "./fixtures/fakeAuthToken";
import { authPrincipal } from "../../lib/authPrincipal";
import { durableAuthStorage } from "../../lib/durableAuthStorage";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { beforeEach, describe, it, expect } from "bun:test";
import { enqueueDispatch, removeDispatch, loadOutbox, updateDispatch, _reopenForTests } from "../idbCache";

// bun has no IndexedDB, and the Dexie singleton may already have failed to
// open in another test file: bind it to fake-indexeddb and reopen.
await _reopenForTests({ indexedDB, IDBKeyRange });

// The outbox is a queue: every dispatch puts a row and deletes it on ack.
// Chromium keeps the index entry of a deleted row until every connection to
// the database closes, and a read through the index steps over all of them.
// With a `ts` index, loading the EMPTY outbox cost 476ms in a day-old tab
// against 3ms by primary key, once per dispatch, and it pinned the desktop
// app's browser process for a day. fake-indexeddb has no dead entries to time,
// so these tests pin the shape that keeps the cost away.

const entry = (id: string, ts: number) => ({ id, action: "x", args: {}, patches: {}, result: null, ts }) as any;

describe("dispatch outbox", () => {
  // Writes land only for a signed-in principal; another test file in the same
  // run may have signed the window out, or swapped the storage the principal
  // tracker reads. Sign in through the app's own token write, then let the
  // tracker re-read.
  beforeEach(async () => {
    installSignedInPrincipal();
    durableAuthStorage.setItem(AUTH_JWT_STORAGE_KEY, issueFakeToken(TEST_PRINCIPAL));
    authPrincipal.check();
    await authPrincipal.resolve();
  });

  it("has no secondary index", async () => {
    const raw = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open("codecast-store");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const names = [...raw.transaction("dispatchOutbox").objectStore("dispatchOutbox").indexNames];
    raw.close();
    expect(names).toEqual([]);
  });

  it("still loads in ts order, and skips acknowledged rows", async () => {
    // A row new to the outbox is stamped past every row already there (engine
    // F39), so rows load in the order they were written.
    await enqueueDispatch(entry("c", 300));
    await enqueueDispatch(entry("a", 100));
    await enqueueDispatch(entry("b", 200));
    await removeDispatch("b");
    expect((await loadOutbox()).map((e) => [e.id, e.ts])).toEqual([["c", 300], ["a", 301]]);
  });

  it("two windows writing at once never store one stamp, and a row put again keeps its stamp (engine F39)", async () => {
    const stamps = await Promise.all([enqueueDispatch(entry("w1", 700)), enqueueDispatch(entry("w2", 700)), enqueueDispatch(entry("w3", 700))]);
    expect(new Set(stamps).size).toBe(3);
    const rows = await loadOutbox();
    const w1 = rows.find((e) => e.id === "w1")!;
    expect(await enqueueDispatch({ ...w1 })).toBe(w1.ts);
  });

  // A row whose first put failed is put again under the stamp it was written
  // with: minted past the rows on disk, it went after this page's later writes,
  // and the later write lost its cell (engine soak 138).
  it("a row put again after a failed put keeps its stamp, below a later row already on disk", async () => {
    await enqueueDispatch(entry("later", 9_001));
    expect(await enqueueDispatch(entry("retried", 9_000), { keepStamp: true })).toBe(9_000);
    const order = (await loadOutbox()).filter((e) => e.id === "later" || e.id === "retried").map((e) => e.id);
    expect(order).toEqual(["retried", "later"]);
  });

  it("a row put again whose stamp another window's row holds, with the next stamp one past it, lands between the two", async () => {
    await enqueueDispatch(entry("theirs", 9_100));
    await enqueueDispatch(entry("next", 9_101));
    const ts = await enqueueDispatch(entry("mine", 9_100), { keepStamp: true });
    expect(ts).toBeGreaterThan(9_100);
    expect(ts).toBeLessThan(9_101);
    const order = (await loadOutbox()).filter((e) => ["theirs", "mine", "next"].includes(e.id)).map((e) => e.id);
    expect(order).toEqual(["theirs", "mine", "next"]);
  });

  // Another window can deliver and remove a row between the engine's read of
  // it and its rewrite (a trim); a put brought the delivered write back to be
  // sent again (engine F26). The update leaves a removed row removed.
  it("updateDispatch rewrites a parked row and never brings back a removed one", async () => {
    await enqueueDispatch({ ...entry("u", 400), patches: { t: { r: { a: 1, b: 2 } } } });
    await updateDispatch("u", (e) => ({ ...e, patches: { t: { r: { b: 2 } } } }));
    await removeDispatch("u");
    await updateDispatch("u", (e) => e);
    await enqueueDispatch(entry("v", 500));
    await updateDispatch("v", (e) => ({ ...e, patches: { t: { r: { b: 3 } } } }));
    const rows = await loadOutbox();
    expect(rows.find((e) => e.id === "u")).toBeUndefined();
    expect(rows.find((e) => e.id === "v")?.patches).toEqual({ t: { r: { b: 3 } } });
  });
});
