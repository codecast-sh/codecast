import { describe, expect, it } from "bun:test";
import { action, createLocalFirstStore, type PlatformConfig } from "@platform/engine";
import { placeInboxRows, useInboxStore } from "../inboxStore";

// ct-113699 (eg-6576, /inbox): "'get' on proxy: property 'chat:<id>' is a
// read-only and non-configurable data property on the proxy target but the
// proxy did not return its actual value".
//
// An action's draft reaches its recipe wrapped by the engine's same-value
// watcher (watchFieldWrites). placeInboxRows runs current() over that draft,
// and current() walks every value the action assigned. A value taken from
// committed state is frozen, and the watcher's get trap hands back a wrapper
// for each object it reads, which a frozen target's invariant forbids: the
// placement throws and the action with it.

const S = "s".repeat(32);
const CONFIG = {
  dbName: "place-over-watched-draft", dbVersion: 1,
  registry: {
    sessions: { persistence: { kind: "collection", key: "sessions" }, localFirst: true, dispatchTable: { table: "conversations", kind: "collection" } },
    pending: { persistence: { kind: "meta", key: "pending" } },
  },
  syncRegistry: { sessions: { isDelta: true } },
} as unknown as PlatformConfig;

describe("placing the inbox over an action's draft", () => {
  it("does not throw when the action assigned a value holding frozen rows (a chat draft)", () => {
    const base = Object.fromEntries(Object.entries(useInboxStore.getState()).filter(([, v]) => typeof v !== "function"));
    // A committed drafts map: the store auto-freezes what an action commits.
    const committedDrafts = Object.freeze({
      "chat:j17g5kwc0bnsbt2qvgxy7zqzkx8m69vf": Object.freeze({ content: "half-written reply" }),
    });
    let placed: unknown;
    const platform = createLocalFirstStore<any>(CONFIG, () => ({
      ...base,
      sessions: { [S]: { _id: S, session_id: "session-s", title: "S", updated_at: Date.now(), message_count: 1 } },
      pending: {},
      drafts: {},
      restoreDrafts: action(function (this: any) {
        this.drafts = committedDrafts;
        placed = placeInboxRows(this);
      }),
    }), { retryDelays: [], lockManager: null, stampClock: null });

    expect(() => platform.useStore.getState().restoreDrafts()).not.toThrow();
    expect(placed).toBeDefined();
    expect(platform.useStore.getState().drafts).toEqual(committedDrafts);
  });
});
