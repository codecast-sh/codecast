// The browser history entry the inbox writes as the session on screen
// changes (lib/sessionHistoryEntry): Back and Forward walk the sessions a
// person viewed, a new blank one included, and never land on a dropped blank.
// Run: cd packages/web && bun test lib/__tests__/sessionHistoryEntry.test.ts
import { describe, expect, test } from "bun:test";
import { blankFate, isDroppedBlankEntry, sessionHistoryWrite } from "../sessionHistoryEntry";

const A = "a".padEnd(32, "0");
const B = "b".padEnd(32, "0");
const STUB = "g66qyxlkitpn1ejh6484r";

describe("sessionHistoryWrite", () => {
  test("switching between real sessions pushes", () => {
    expect(sessionHistoryWrite(B, A, `/conversation/${A}`)).toEqual({ path: `/conversation/${B}`, mode: "push", state: { inboxId: B } });
    expect(sessionHistoryWrite(B, A, `/inbox?s=${A}`)?.mode).toBe("push");
  });

  test("a new session pushes its own marked entry, spelled on the inbox", () => {
    expect(sessionHistoryWrite(STUB, A, `/conversation/${A}`)).toEqual({ path: `/inbox?s=${STUB}`, mode: "push", state: { inboxId: STUB, blank: true, from: A } });
  });

  test("an empty blank left for the session it was opened from steps back; left for somewhere new, it gives way", () => {
    const own = { inboxId: STUB, blank: true, from: A };
    expect(sessionHistoryWrite(A, STUB, `/inbox?s=${STUB}`, null, own)?.mode).toBe("back");
    expect(sessionHistoryWrite(B, STUB, `/inbox?s=${STUB}`, null, own)?.mode).toBe("replace");
    // Drafted or sent, it stays a place: going back to A is a new step.
    expect(sessionHistoryWrite(A, STUB, `/inbox?s=${STUB}`, true, own)?.mode).toBe("push");
  });

  test("the blank's entry takes its server id in place", () => {
    expect(sessionHistoryWrite(B, STUB, `/inbox?s=${STUB}`)).toEqual({ path: `/conversation/${B}`, mode: "replace", state: { inboxId: B } });
  });

  test("a sent blank is a place: leaving it before its create answers pushes, and it still takes its server id in place", () => {
    const STUB2 = "u8f1qd3bfdcbhpx92cmm6";
    expect(sessionHistoryWrite(STUB2, STUB, `/inbox?s=${STUB}`, true)?.mode).toBe("push");
    expect(sessionHistoryWrite(A, STUB, `/inbox?s=${STUB}`, B)?.mode).toBe("push");
    expect(sessionHistoryWrite(B, STUB, `/inbox?s=${STUB}`, B)?.mode).toBe("replace");
    // Unsent and left: no place to come back to.
    expect(sessionHistoryWrite(STUB2, STUB, `/inbox?s=${STUB}`, null)?.mode).toBe("replace");
  });

  test("the first resolution from the bare inbox, and a respelling, replace", () => {
    expect(sessionHistoryWrite(A, null, "/inbox")?.mode).toBe("replace");
    expect(sessionHistoryWrite(STUB, null, "/inbox")?.mode).toBe("replace");
    expect(sessionHistoryWrite(A, A, `/inbox?s=${A}`)?.mode).toBe("replace");
  });

  test("nothing to write when the address bar already names the target", () => {
    expect(sessionHistoryWrite(A, A, `/conversation/${A}?focus=1`)).toBeNull();
    expect(sessionHistoryWrite(STUB, STUB, `/inbox?s=${STUB}`)).toBeNull();
  });
});

describe("isDroppedBlankEntry", () => {
  const marked = { inboxId: STUB, blank: true };

  test("a blank's own entry, once the store no longer holds the blank and it was never sent", () => {
    expect(isDroppedBlankEntry(STUB, marked, false, null)).toBe(true);
  });

  test("not while the blank is held, once it was sent, or for an id the entry did not mark", () => {
    expect(isDroppedBlankEntry(STUB, marked, true, null)).toBe(false);
    // Created since: the inbox follows the stub to its real id.
    expect(isDroppedBlankEntry(STUB, marked, false, B)).toBe(false);
    // A short id or a session UUID in a link is the resolver's to find.
    expect(isDroppedBlankEntry("jx7e4f8", null, false, null)).toBe(false);
    expect(isDroppedBlankEntry("jx7e4f8", marked, false, null)).toBe(false);
    expect(isDroppedBlankEntry(A, { inboxId: A, blank: true }, false, null)).toBe(false);
  });
});

describe("blankFate", () => {
  const store = (mapped: Record<string, string>, creating: string[] = [], rows: Record<string, { _hasDraft?: boolean; message_count?: number }> = {}) => ({
    getConvexId: (id: string) => mapped[id],
    pendingSessionCreates: Object.fromEntries(creating.map((id) => [id, Promise.resolve("")])),
    sessions: rows,
  });

  test("its server id once created, true while creating, holding a draft or messages, null while empty and unsent", () => {
    expect(blankFate(STUB, store({ [STUB]: B }, [STUB]))).toBe(B);
    expect(blankFate(STUB, store({}, [STUB]))).toBe(true);
    expect(blankFate(STUB, store({}, [], { [STUB]: { _hasDraft: true } }))).toBe(true);
    expect(blankFate(STUB, store({}, [], { [STUB]: { message_count: 1 } }))).toBe(true);
    expect(blankFate(STUB, store({}, [], { [STUB]: { message_count: 0 } }))).toBeNull();
    expect(blankFate(STUB, store({}))).toBeNull();
    expect(blankFate(A, store({ [A]: A }))).toBeNull();
  });
});
