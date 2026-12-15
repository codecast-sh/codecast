import { describe, expect, test } from "bun:test";
import { classifyStaleCards, isApproval, staleDays, type CardFacts } from "./staleCards";

const H = 3_600_000;
const T0 = new Date(2026, 11, 10, 9, 0, 0).getTime();
const card = (over: Partial<CardFacts> & Pick<CardFacts, "id">): CardFacts => ({
  short_id: over.id,
  status: "answered",
  question: "Land it?",
  created_at: T0,
  resolved_at: T0 + H,
  group: "ct-1",
  resolved_by_person: true,
  ...over,
});
const kinds = (cards: CardFacts[], now = T0 + 100 * H) => classifyStaleCards(cards, now).map((s) => `${s.id}:${s.kind}`).sort();

describe("classifyStaleCards", () => {
  test("a question asked again on the same task after the person approved it is re-asked", () => {
    const first = card({ id: "sd-1", answer_label: "Approve merge" });
    const again = card({ id: "sd-2", created_at: T0 + 2 * H, resolved_at: T0 + 3 * H, answer_label: "Approve merge" });
    expect(kinds([first, again])).toEqual(["sd-2:reasked"]);
    expect(classifyStaleCards([first, again], T0)[0]).toMatchObject({ after: "sd-1", from: T0 + 2 * H, until: T0 + 3 * H });
  });

  test("an 'Asked again' card names the approval it repeats, even when the question changed", () => {
    const first = card({ id: "sd-1", group: "run-a", answer_label: "Ship" });
    const again = card({ id: "sd-2", group: "run-b", question: "Land it now?", created_at: T0 + 2 * H, status: "pending", resolved_at: undefined, context_md: '**Asked again.** Jason answered "Ship" on sd-1, and the run came back.' });
    expect(kinds([first, again])).toEqual(["sd-2:reasked"]);
  });

  test("a question asked again after a Revise, on another task, or before the answer is not re-asked", () => {
    const revised = card({ id: "sd-1", answer_label: "Revise" });
    const afterRevise = card({ id: "sd-2", created_at: T0 + 2 * H, resolved_at: T0 + 3 * H });
    const otherTask = card({ id: "sd-3", group: "ct-9", created_at: T0 + 2 * H, resolved_at: T0 + 3 * H });
    const approvedLater = card({ id: "sd-4", group: "ct-5", answer_label: "Approve", resolved_at: T0 + 5 * H });
    const askedBefore = card({ id: "sd-5", group: "ct-5", created_at: T0 + 2 * H, resolved_at: T0 + 3 * H });
    expect(kinds([revised, afterRevise, otherTask, approvedLater, askedBefore])).toEqual([]);
  });

  test("a dismissal after the session worked on is stale from when it moved on; one before is not", () => {
    const late = card({ id: "sd-1", status: "dismissed", moved_on_at: T0 + H / 2, resolved_at: T0 + 2 * H });
    const early = card({ id: "sd-2", status: "dismissed", moved_on_at: T0 + 3 * H, resolved_at: T0 + 2 * H });
    const byRole = card({ id: "sd-3", status: "dismissed", moved_on_at: T0 + H / 2, resolved_at: T0 + 2 * H, resolved_by_person: false });
    expect(kinds([late, early, byRole])).toEqual(["sd-1:dismissed_moved_on"]);
    expect(classifyStaleCards([late], T0)[0]).toMatchObject({ from: T0 + H / 2, until: T0 + 2 * H });
  });

  test("a card left waiting on a done or dropped task is stale from the close, unless it closed with the task", () => {
    const now = T0 + 10 * H;
    const waiting = card({ id: "sd-1", status: "pending", resolved_at: undefined, task_closed_at: T0 + 2 * H });
    const answeredLate = card({ id: "sd-2", group: "ct-2", resolved_at: T0 + 5 * H, task_closed_at: T0 + 2 * H });
    const closedWithTask = card({ id: "sd-3", group: "ct-3", status: "withdrawn", resolved_at: T0 + 2 * H + 1000, task_closed_at: T0 + 2 * H });
    const answeredFirst = card({ id: "sd-4", group: "ct-4", resolved_at: T0 + H, task_closed_at: T0 + 2 * H });
    expect(kinds([waiting, answeredLate, closedWithTask, answeredFirst], now)).toEqual(["sd-1:pending_on_closed_task", "sd-2:pending_on_closed_task"]);
    expect(classifyStaleCards([waiting], now)[0]).toMatchObject({ from: T0 + 2 * H, until: now });
  });

  test("a card asked onto a task already done is stale from its ask: the work it asks about is finished", () => {
    const now = T0 + 10 * H;
    const askedAfter = card({ id: "sd-1", status: "pending", resolved_at: undefined, created_at: T0 + 3 * H, task_closed_at: T0 + 2 * H });
    expect(classifyStaleCards([askedAfter], now)).toEqual([{ id: "sd-1", short_id: "sd-1", kind: "pending_on_closed_task", from: T0 + 3 * H, until: now }]);
  });

  test("a waiting card every queue hides is stale now", () => {
    const now = T0 + 10 * H;
    const hidden = card({ id: "sd-1", status: "pending", resolved_at: undefined, hidden_now: true });
    expect(classifyStaleCards([hidden], now)).toEqual([{ id: "sd-1", short_id: "sd-1", kind: "hidden_waiting", from: now, until: now }]);
  });

  test("a card that never reached a queue is never stale", () => {
    const first = card({ id: "sd-1", answer_label: "Approve" });
    const checking = card({ id: "sd-2", status: "checking", created_at: T0 + 2 * H, resolved_at: undefined, task_closed_at: T0, hidden_now: true });
    expect(kinds([first, checking])).toEqual([]);
  });
});

test("isApproval reads the words that let work go ahead", () => {
  expect(["Approve merge", "Ship", "Yes", "Fund it", "lgtm"].map(isApproval)).toEqual([true, true, true, false, true]);
  expect(isApproval(undefined)).toBe(false);
});

describe("staleDays", () => {
  test("a card counts on every local day it was stale, once per day across kinds", () => {
    const since = T0 - 24 * H;
    const now = T0 + 48 * H;
    const days = staleDays([
      { id: "a", short_id: "sd-1", kind: "reasked", from: T0, until: T0 + 26 * H },
      { id: "a", short_id: "sd-1", kind: "pending_on_closed_task", from: T0 + H, until: T0 + 2 * H },
      { id: "b", short_id: "sd-2", kind: "hidden_waiting", from: now, until: now },
    ], since, now);
    expect(days.map((d) => [d.day, d.total])).toEqual([["2026-12-09", 0], ["2026-12-10", 1], ["2026-12-11", 1], ["2026-12-12", 1]]);
    expect(days[1].kinds).toEqual({ reasked: ["sd-1"], dismissed_moved_on: [], pending_on_closed_task: ["sd-1"], hidden_waiting: [] });
    expect(days[3].kinds.hidden_waiting).toEqual(["sd-2"]);
  });

  test("a span that began before the window counts only inside it", () => {
    const days = staleDays([{ id: "a", kind: "reasked", from: T0 - 72 * H, until: T0 }], T0 - 24 * H, T0 + H);
    expect(days.map((d) => d.total)).toEqual([1, 1]);
  });
});
