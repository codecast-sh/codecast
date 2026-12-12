// The browser's half of "only my top priorities": the waiting chime follows
// the same rule as the server's push (convex lib/priorityFocus).
import { expect, test } from "bun:test";
import { focusHoldsSession, type FocusState } from "../priorityFocus";

const state = (extra: Partial<FocusState> = {}): FocusState => ({
  currentUser: { _id: "me", priority_focus: { on: true, top: 1, always: [], never: [], unfiled: false } },
  priorityRanks: { p1: { rank: 1 }, p2: { rank: 2 } },
  sessionNotify: {},
  sessions: {},
  ...extra,
});

test("holds the chime for my session outside the set, never for one inside it", () => {
  expect(focusHoldsSession(state(), { _id: "a", user_id: "me", priority_id: "p1" })).toBe(false);
  expect(focusHoldsSession(state(), { _id: "b", user_id: "me", priority_id: "p2" })).toBe(true);
  expect(focusHoldsSession(state(), { _id: "c", user_id: "me" })).toBe(true);
});

test("off, someone else's session, or a session I set to ring: never held", () => {
  expect(focusHoldsSession(state({ currentUser: { _id: "me" } }), { _id: "b", user_id: "me", priority_id: "p2" })).toBe(false);
  expect(focusHoldsSession(state(), { _id: "b", user_id: "them", priority_id: "p2" })).toBe(false);
  expect(focusHoldsSession(state({ sessionNotify: { "sn:b": { level: "needs_input" } } }), { _id: "b", user_id: "me", priority_id: "p2" })).toBe(false);
});

test("my priority that is no longer active rings only when switched on, whatever the unfiled switch says", () => {
  const focus = { on: true, top: 1, always: [], never: [], unfiled: true };
  const s = state({ currentUser: { _id: "me", priority_focus: focus }, priorities: { done: { user_id: "me" } } });
  expect(focusHoldsSession(s, { _id: "d", user_id: "me", priority_id: "done" })).toBe(true);
  const pinned = state({ currentUser: { _id: "me", priority_focus: { ...focus, always: ["done"] } }, priorities: { done: { user_id: "me" } } });
  expect(focusHoldsSession(pinned, { _id: "d", user_id: "me", priority_id: "done" })).toBe(false);
});

test("a worker reads its parent's priority", () => {
  const s = state({ sessions: { parent: { _id: "parent", user_id: "me", priority_id: "p1" } } });
  expect(focusHoldsSession(s, { _id: "w", user_id: "me", parent_conversation_id: "parent" })).toBe(false);
});
