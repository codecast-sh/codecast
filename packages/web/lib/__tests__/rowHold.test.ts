import { expect, test } from "bun:test";
import { NO_ROW_HOLDS, holdChangedFields, withHeldFields, withLiveRows } from "../rowHold";

test("a run of presses holds each field at its value before the first press", () => {
  const a0 = { _id: "a", is_pinned: false, inbox_pinned_at: null as number | null, title: "A" };
  const a1 = { ...a0, is_pinned: true, inbox_pinned_at: 5 };
  const a2 = { ...a1, is_pinned: false, inbox_pinned_at: null };
  let holds = holdChangedFields(NO_ROW_HOLDS, "a", a0, a1);
  holds = holdChangedFields(holds, "a", a1, a2);
  expect(holds).toEqual({ a: { is_pinned: false, inbox_pinned_at: null } });
  expect(holdChangedFields(holds, "a", a2, a2)).toBe(holds);
});

test("placement reads held fields while the cards get the live row back", () => {
  const live = { a: { _id: "a", is_pinned: true, title: "A2" }, b: { _id: "b", is_pinned: false, title: "B" } };
  const holds = { a: { is_pinned: false } };
  const placedOver = withHeldFields(live, holds);
  expect(placedOver.a).toEqual({ _id: "a", is_pinned: false, title: "A2" });
  expect(placedOver.b).toBe(live.b);
  expect(withHeldFields(live, NO_ROW_HOLDS)).toBe(live);
  const placed = { pinned: [], working: [placedOver.b, placedOver.a], count: 2 };
  const shown = withLiveRows(placed, live, holds);
  expect(shown.working[1]).toBe(live.a);
  expect(shown.working[0]).toBe(live.b);
  expect(shown.count).toBe(2);
});
