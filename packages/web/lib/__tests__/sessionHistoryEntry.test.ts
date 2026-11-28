// The browser history entry the inbox writes as the session on screen
// changes (lib/sessionHistoryEntry): Back and Forward walk the sessions a
// person viewed, a new blank one included, and never land on a dropped blank.
// Run: cd packages/web && bun test lib/__tests__/sessionHistoryEntry.test.ts
import { describe, expect, test } from "bun:test";
import { isDroppedBlankEntry, sessionHistoryWrite } from "../sessionHistoryEntry";

const A = "a".padEnd(32, "0");
const B = "b".padEnd(32, "0");
const STUB = "g66qyxlkitpn1ejh6484r";

describe("sessionHistoryWrite", () => {
  test("switching between real sessions pushes", () => {
    expect(sessionHistoryWrite(B, A, `/conversation/${A}`)).toEqual({ path: `/conversation/${B}`, mode: "push", state: { inboxId: B } });
    expect(sessionHistoryWrite(B, A, `/inbox?s=${A}`)?.mode).toBe("push");
  });

  test("a new session pushes its own marked entry, spelled on the inbox", () => {
    expect(sessionHistoryWrite(STUB, A, `/conversation/${A}`)).toEqual({ path: `/inbox?s=${STUB}`, mode: "push", state: { inboxId: STUB, blank: true } });
  });

  test("the blank's entry takes its server id in place", () => {
    expect(sessionHistoryWrite(B, STUB, `/inbox?s=${STUB}`)).toEqual({ path: `/conversation/${B}`, mode: "replace", state: { inboxId: B } });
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

  test("a blank's own entry, once the store no longer holds the blank", () => {
    expect(isDroppedBlankEntry(STUB, marked, false)).toBe(true);
  });

  test("not while the blank is held, and not for an id the entry did not mark", () => {
    expect(isDroppedBlankEntry(STUB, marked, true)).toBe(false);
    // A short id or a session UUID in a link is the resolver's to find.
    expect(isDroppedBlankEntry("jx7e4f8", null, false)).toBe(false);
    expect(isDroppedBlankEntry("jx7e4f8", marked, false)).toBe(false);
    expect(isDroppedBlankEntry(A, { inboxId: A, blank: true }, false)).toBe(false);
  });
});
