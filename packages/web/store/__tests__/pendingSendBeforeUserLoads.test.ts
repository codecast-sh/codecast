import "fake-indexeddb/auto";
import { TEST_PRINCIPAL, installSignedInPrincipal } from "./fixtures/signedInPrincipal";
import { AUTH_JWT_STORAGE_KEY } from "./fixtures/fakeAuthToken";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import Dexie from "dexie";
import { beforeEach, describe, expect, it } from "bun:test";

// The cache persists only in a browser window; stand one in before it loads.
if (typeof (globalThis as any).window === "undefined") (globalThis as any).window = globalThis;
const { useInboxStore } = await import("../inboxStore");
const { _reopenForTests, PERSISTENCE_AVAILABLE, flushPendingMessageJournal, loadCache } = await import("../idbCache");

await _reopenForTests({ indexedDB, IDBKeyRange });

// ct-112959 (eg-6511): a person is signed in (their token is in this window)
// but the store's currentUser has not arrived yet, as on /start right after
// signup. Writing a pending message then threw "Sign in before sending a
// message so it can be saved safely." out of the store's write step, so the
// send itself failed and the message was lost.
describe("sending before the signed-in user has loaded", () => {
  beforeEach(() => {
    installSignedInPrincipal();
    useInboxStore.setState({ currentUser: null, messages: {}, pendingMessages: {}, pagination: {} } as any);
  });

  it("persistence is on in this window", () => {
    expect(PERSISTENCE_AVAILABLE).toBe(true);
  });

  it("keeps the message instead of throwing", () => {
    const store = useInboxStore.getState();
    let clientId: string | undefined;
    let thrown: string | undefined;
    try {
      clientId = store.addOptimisticMessage("c1", "hello before my user row arrived");
    } catch (error: any) {
      thrown = [error?.message, error?.cause?.message].filter(Boolean).join(" <- ");
    }
    expect(thrown).toBeUndefined();
    const pending = useInboxStore.getState().pendingMessages.c1 ?? [];
    expect(pending.map((m: any) => m.content)).toEqual(["hello before my user row arrived"]);
    expect(clientId).toBeTruthy();
  });

  it("saves it under the signed-in account, where a reload finds it after the user row arrives", async () => {
    useInboxStore.getState().addOptimisticMessage("c2", "typed on /start");
    useInboxStore.setState({ currentUser: { _id: TEST_PRINCIPAL } } as any);
    await flushPendingMessageJournal();

    const disk = new Dexie("codecast-store", { indexedDB, IDBKeyRange });
    await disk.open();
    const rows = await disk.table("meta").where("key").startsWith("pendingInput:v1:").toArray();
    disk.close();
    const mine = rows.filter((row: any) => row.value?.message?.content === "typed on /start");
    expect(mine.map((row: any) => row.key.startsWith(`pendingInput:v1:${TEST_PRINCIPAL}:`))).toEqual([true]);

    const reloaded = await loadCache(["pendingMessages"], { currentUser: { _id: TEST_PRINCIPAL } });
    expect((reloaded?.pendingMessages?.c2 ?? []).map((m: any) => m.content)).toEqual(["typed on /start"]);
  });

  it("with no account at all, keeps the message on screen and writes it under no one", async () => {
    localStorage.removeItem(AUTH_JWT_STORAGE_KEY);
    const store = useInboxStore.getState();
    expect(() => store.addOptimisticMessage("c3", "typed while signed out")).not.toThrow();
    expect((useInboxStore.getState().pendingMessages.c3 ?? []).map((m: any) => m.content)).toEqual(["typed while signed out"]);
    await flushPendingMessageJournal();

    const disk = new Dexie("codecast-store", { indexedDB, IDBKeyRange });
    await disk.open();
    const rows = await disk.table("meta").where("key").startsWith("pendingInput:v1:").toArray();
    disk.close();
    expect(rows.filter((row: any) => row.value?.message?.content === "typed while signed out")).toEqual([]);
  });
});
