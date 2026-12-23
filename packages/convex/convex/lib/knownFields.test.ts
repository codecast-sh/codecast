import { expect, test } from "bun:test";
import { v } from "convex/values";
import { knownFields } from "./knownFields";

const shape = v.object({
  name: v.string(),
  meta: v.optional(v.any()),
  rows: v.optional(v.array(v.object({ id: v.string() }))),
  byKey: v.optional(v.record(v.string(), v.object({ n: v.number() }))),
  place: v.optional(v.union(v.null(), v.object({ ip: v.string() }))),
  either: v.optional(v.union(v.object({ a: v.string() }), v.object({ b: v.string() }))),
});

function run(value: unknown) {
  const dropped = new Set<string>();
  return { out: knownFields(shape, value, dropped), dropped: [...dropped] };
}

test("unknown fields go at every depth, and each path is named once", () => {
  const { out, dropped } = run({
    name: "x", added: 1,
    rows: [{ id: "1", extra: true }, { id: "2", extra: false }],
    byKey: { k: { n: 1, extra: 2 } },
    place: { ip: "1.1.1.1", zone: "z" },
  });
  expect(out).toEqual({ name: "x", rows: [{ id: "1" }, { id: "2" }], byKey: { k: { n: 1 } }, place: { ip: "1.1.1.1" } });
  expect(dropped).toEqual(["added", "rows[].extra", "byKey.*.extra", "place.zone"]);
});

test("everything else reaches the validator as it came", () => {
  const value = { name: 5, meta: { anything: [1] }, rows: "not a list", place: null, either: { b: "x", extra: 1 } };
  const { out, dropped } = run(value);
  expect(out).toEqual(value);
  expect(dropped).toEqual([]);
});

test("a key named like an Object method is still unknown", () => {
  expect(run({ name: "x", constructor: "y", toString: "z" }).dropped).toEqual(["constructor", "toString"]);
});
