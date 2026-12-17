import "fake-indexeddb/auto";
import "./fixtures/signedInPrincipal";
import { indexedDB, IDBKeyRange } from "fake-indexeddb";
import { beforeEach, describe, expect, it } from "bun:test";

// The cache persists only in a browser window; stand one in before it loads.
if (typeof (globalThis as any).window === "undefined") (globalThis as any).window = globalThis;
const { useInboxStore } = await import("../inboxStore");
const { _reopenForTests, PERSISTENCE_AVAILABLE } = await import("../idbCache");

await _reopenForTests({ indexedDB, IDBKeyRange });

// ct-112959 (eg-6511): a person is signed in (their token is in this window)
// but the store's currentUser has not arrived yet, as on /start right after
// signup. Writing a pending message then threw "Sign in before sending a
// message so it can be saved safely." out of the store's write step, so the
// send itself failed and the message was lost.
describe("sending before the signed-in user has loaded", () => {
  beforeEach(() => {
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
});
