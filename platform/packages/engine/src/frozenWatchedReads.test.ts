// The same-value watcher (watchFieldWrites) wraps an action's draft. A get trap
// must return a read-only, non-configurable data property's own value (the
// Proxy invariant), so a frozen object's fields come back unwrapped. codecast
// prod crashed with "'get' on proxy: property … is a read-only and
// non-configurable data property" reading a frozen value's nested object
// through the watched draft (ct-113698).
import { describe, expect, it } from "bun:test";
import { watchFieldWrites } from "./sameValueWrites";

const A = "a".repeat(32);

describe("a frozen value read through the same-value watcher", () => {
  it("passes a frozen object's nested fields through, at the top, in a plain value and in a collection", () => {
    const inner = { x: 1 };
    const row = { _id: A, title: "t", meta: { y: 2 } };
    const draft = Object.freeze({
      cfg: Object.freeze({ inner }),
      items: Object.freeze({ [A]: Object.freeze(row) }),
    });
    const w = watchFieldWrites(draft, new Set(["items"]), () => {});
    expect(w.cfg).toBe(draft.cfg);
    expect(w.items).toBe(draft.items);
    expect(w.cfg.inner).toBe(inner);
    expect(w.items[A]).toBe(draft.items[A]);
    expect(w.items[A].meta.y).toBe(2);
  });

  it("still reports a write to an unfrozen record beside a frozen one", () => {
    const writes: Array<{ field: string; value: unknown }> = [];
    const draft: any = { cfg: Object.freeze({ inner: { x: 1 } }), items: { [A]: { _id: A, title: "t" } } };
    const w = watchFieldWrites(draft, new Set(["items"]), (wr) => writes.push({ field: wr.field, value: wr.value }));
    expect(w.cfg.inner.x).toBe(1);
    w.items[A].title = "u";
    expect(writes).toEqual([{ field: "title", value: "u" }]);
  });
});
