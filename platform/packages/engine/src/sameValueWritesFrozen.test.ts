// eg-6576 (ct-113699): the watcher's get traps wrapped every object they read,
// and a Proxy may not answer a read of a frozen property with anything but the
// target's own value. An action that assigned committed (frozen) rows and then
// took current() of its draft threw "'get' on proxy: property 'chat:<id>' is a
// read-only and non-configurable data property".
import { describe, expect, it } from "bun:test";
import { create, current, isDraft } from "mutative";
import { watchFieldWrites } from "./sameValueWrites";

const A = "a".repeat(32);
const frozenRows = () => Object.freeze({ [`chat:${A}`]: Object.freeze({ content: "half-written reply", meta: Object.freeze({ n: 1 }) }) });

// Walks a value and fails on any proxy left in it (a draft, or a wrapper,
// which a proxy-free deep equal with the bare draft's current() rules out).
function noDrafts(v: unknown, seen = new Set<object>()): void {
  if (v === null || typeof v !== "object" || seen.has(v)) return;
  seen.add(v);
  expect(isDraft(v)).toBe(false);
  for (const k of Object.keys(v)) noDrafts((v as any)[k], seen);
}

describe("the same-value watcher over frozen values", () => {
  it("reads a frozen property through each kind of wrapper as the target's own value", () => {
    const base = { items: { [A]: { _id: A, title: "t" } }, plainKey: {}, frozenItems: {} };
    create(base, (draft) => {
      const writes: unknown[] = [];
      const w = watchFieldWrites(draft, new Set(["items", "frozenItems"]), (x) => writes.push(x));
      const rows = frozenRows();
      // plain: an unwatched key assigned a frozen map.
      w.plainKey = { rows };
      expect(() => w.plainKey.rows[`chat:${A}`]).not.toThrow();
      expect(w.plainKey.rows[`chat:${A}`]).toBe(rows[`chat:${A}`]);
      // collection: a watched key assigned a frozen collection; the record and
      // the record's object field are its own values.
      w.frozenItems = rows;
      expect(w.frozenItems[`chat:${A}`]).toBe(rows[`chat:${A}`]);
      expect(w.frozenItems[`chat:${A}`].meta).toBe(rows[`chat:${A}`].meta);
      // record: a watched draft record assigned a frozen object field.
      w.items[A].meta = rows[`chat:${A}`].meta;
      expect(w.items[A].meta).toBe(rows[`chat:${A}`].meta);
      // top: a frozen draft root (the store hands no such draft, but the trap holds).
      const top = watchFieldWrites(rows, new Set(["x"]), () => {});
      expect(top[`chat:${A}`]).toBe(rows[`chat:${A}`]);
      // Writes into a draft row are still reported.
      w.items[A].title = "t";
      expect(writes).toContainEqual({ storeKey: "items", recordId: A, field: "title", value: "t" });
    });
  });

  it("current() of a wrapped draft equals current() of the bare draft, with no proxy in it", () => {
    const base = { items: { [A]: { _id: A, title: "t" } }, drafts: {} as Record<string, unknown> };
    create(base, (draft) => {
      const w = watchFieldWrites(draft, new Set(["items", "drafts"]), () => {});
      w.drafts = frozenRows();
      w.other = { nested: frozenRows() };
      w.items[A].title = "u";
      let wrapped: unknown;
      expect(() => { wrapped = current(w); }).not.toThrow();
      expect(wrapped).toEqual(current(draft));
      noDrafts(wrapped);
    });
  });
});
