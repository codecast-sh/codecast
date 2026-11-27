import { describe, expect, it } from "bun:test";
import { create } from "mutative";
import { freezeTable, revokedDraftPaths } from "./freeze";

// The hazard freezeTable exists for: mutative's commit skips frozen values, so a
// draft inside one is never finalized and is revoked when the recipe ends.

const base = () => Object.freeze({ rows: Object.freeze({ a: Object.freeze({ _id: "a", n: 1 }) }) as Record<string, any> });

describe("freezeTable", () => {
  it("freezes a value that holds no draft", () => {
    const value = { a: { _id: "a" } };
    expect(Object.isFrozen(freezeTable(value))).toBe(true);
  });

  it("leaves a value holding a draft unfrozen, so the commit finalizes it", () => {
    const state = base();
    const next = create(state, (draft: any) => {
      const copy = freezeTable({ ...draft.rows, b: { _id: "b", n: 2 } });
      expect(Object.isFrozen(copy)).toBe(false);
      draft.rows = copy;
    });
    expect(next.rows.a.n).toBe(1);
    expect(next.rows.b.n).toBe(2);
    expect(revokedDraftPaths(state, next)).toEqual([]);
  });
});

describe("revokedDraftPaths", () => {
  it("finds the rows a frozen copy made through the draft left revoked", () => {
    const state = base();
    const next = create(state, (draft: any) => {
      draft.rows = Object.freeze({ ...draft.rows });
    });
    expect(() => next.rows.a.n).toThrow();
    expect(revokedDraftPaths(state, next)).toEqual(["rows.a"]);
  });

  it("finds a revoked draft one level down, inside a row", () => {
    const state = Object.freeze({ rows: Object.freeze({ a: { _id: "a" } }) as Record<string, any>, meta: Object.freeze({ tag: { v: 1 } }) });
    const next = create(state, (draft: any) => {
      draft.rows = Object.freeze({ a: { _id: "a", tag: draft.meta.tag } });
    });
    expect(revokedDraftPaths(state, next)).toEqual(["rows.a.tag"]);
  });

  it("reads only values that changed and are frozen", () => {
    const state = base();
    const next = create(state, (draft: any) => {
      draft.rows = { ...draft.rows };
    });
    expect(next.rows.a.n).toBe(1);
    expect(revokedDraftPaths(state, next)).toEqual([]);
  });
});
