// The browser's half of "only my top priorities": the waiting chime follows
// the same rule as the server's push (convex lib/priorityFocus).
import { expect, test } from "bun:test";
import { focusHoldsSession, type FocusState } from "../priorityFocus";

const state = (extra: Partial<FocusState> = {}): FocusState => ({
  currentUser: { _id: "me", priority_focus: [{ workspace: "team:t", top: 1 }] },
  priorityRanks: { p1: { rank: 1, workspace: "team:t" }, p2: { rank: 2, workspace: "team:t" } },
  sessionNotify: {},
  sessions: {},
  ...extra,
});

test("holds the chime for my session outside the workspace's top N, never for one inside it", () => {
  expect(focusHoldsSession(state(), { _id: "a", user_id: "me", priority_id: "p1" })).toBe(false);
  expect(focusHoldsSession(state(), { _id: "b", user_id: "me", priority_id: "p2" })).toBe(true);
  expect(focusHoldsSession(state(), { _id: "c", user_id: "me", team_id: "t" })).toBe(true);
});

test("a workspace on All rings: my personal session with no priority", () => {
  expect(focusHoldsSession(state(), { _id: "p", user_id: "me" })).toBe(false);
  expect(focusHoldsSession(state(), { _id: "q", user_id: "me", team_id: "t", is_private: true })).toBe(false);
});

test("no lines, someone else's session, or a session I set to ring: never held", () => {
  expect(focusHoldsSession(state({ currentUser: { _id: "me" } }), { _id: "b", user_id: "me", priority_id: "p2" })).toBe(false);
  expect(focusHoldsSession(state(), { _id: "b", user_id: "them", priority_id: "p2" })).toBe(false);
  expect(focusHoldsSession(state({ sessionNotify: { "sn:b": { level: "needs_input" } } }), { _id: "b", user_id: "me", priority_id: "p2" })).toBe(false);
});

test("my priority that is no longer active is held under its workspace's top N", () => {
  const s = state({ priorities: { done: { user_id: "me", workspace: "team:t" } } });
  expect(focusHoldsSession(s, { _id: "d", user_id: "me", priority_id: "done" })).toBe(true);
});

test("a worker reads its parent's priority", () => {
  const s = state({ sessions: { parent: { _id: "parent", user_id: "me", priority_id: "p1" } } });
  expect(focusHoldsSession(s, { _id: "w", user_id: "me", parent_conversation_id: "parent" })).toBe(false);
});
