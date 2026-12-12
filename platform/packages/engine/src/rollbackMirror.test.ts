import { describe, expect, it } from "bun:test";
import { releaseActionFieldLocks } from "./middleware";
import type { ActionFieldLock, PendingEntry } from "./types";

// RC31 soak mid-nt fresh-default 881: a host's write displaces its mirror of a follower's older write; the follower
// settles that lock on seeing the host's newer write; the host's send is refused, and its rollback re-planted the
// displaced mirror, which no window held any more, so the host showed the follower's old value instead of the
// server's until the page went. A rollback no longer re-plants a displaced mirror: the cell takes what the server said.

const ID = "k".repeat(32);
const KEY = `items:${ID}:title`;

function refusedOverMirror(seen: unknown[] | undefined) {
  const mirror: PendingEntry = { type: "field", value: "b", ts: 1, lock: "f.1", base: "s", mirror: true } as PendingEntry;
  const mine: PendingEntry = { type: "field", value: "c", ts: 2, lock: "h.1", base: "s", ...(seen ? { seen } : {}) } as PendingEntry;
  const state = { items: { [ID]: { _id: ID, title: "c" } }, pending: { [KEY]: mine } };
  const lock: ActionFieldLock = { key: KEY, storeKey: "items", recordId: ID, field: "title", ts: 2, value: "c", prior: "b", hadPrior: true, lock: "h.1", priorLock: mirror };
  return releaseActionFieldLocks(state, [lock]);
}

describe("a refused write over a host mirror of a follower's write (RC31 881)", () => {
  it("does not re-plant the displaced mirror; the cell takes the server's newest seen value", () => {
    const out = refusedOverMirror(["c"]);
    expect(out).not.toBeNull();
    expect(out!.pending[KEY]).toBeUndefined();
    expect(out!.slices.items[ID].title).toBe("c");
  });

  it("with nothing seen since, the cell goes back to the lock's server base, not the follower's value", () => {
    const out = refusedOverMirror(undefined);
    expect(out!.pending[KEY]).toBeUndefined();
    expect(out!.slices.items[ID].title).toBe("s");
  });
});
