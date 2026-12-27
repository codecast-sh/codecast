// An older page of the Answered view drops only what it vouches for: the
// workspace's answered rows (all past the viewer's queue feed's day),
// from just after the oldest answer it read up to where the last page
// stopped. A row tied at the page's oldest answer waits for the next page,
// which may still send it; the last page vouches for everything older.
import { describe, expect, test } from "bun:test";
import { olderPageScope } from "../useAnsweredHistory";

const WS = "team:t1";
const row = (resolved_at: number, extra: Record<string, unknown> = {}) =>
  ({ _id: `d${resolved_at}`, status: "answered", in_queue: false, team_workspace: WS, resolved_at, created_at: 0, ...extra }) as any;

describe("olderPageScope", () => {
  const first = olderPageScope(WS, { at: 100, inclusive: false }, { isDone: false, reached: 60 });

  test("the first page vouches for (reached, before)", () => {
    expect([100, 99, 61, 60, 59].map((t) => first(row(t)))).toEqual([false, true, true, false, false]);
  });

  test("a later page's range includes the previous page's oldest answer", () => {
    const next = olderPageScope(WS, { at: 60, inclusive: true }, { isDone: false, reached: 20 });
    expect([61, 60, 21, 20].map((t) => next(row(t)))).toEqual([false, true, true, false]);
  });

  test("the last page vouches for everything older", () => {
    const last = olderPageScope(WS, { at: 20, inclusive: true }, { isDone: true, reached: 5 });
    expect([20, 5, 1].map((t) => last(row(t)))).toEqual([true, true, true]);
  });

  test("never another workspace's row or an open one; one the viewer was asked is the page's too, past the queue's day", () => {
    expect(first(row(80, { team_workspace: "team:t2" }))).toBe(false);
    expect(first(row(80, { status: "pending" }))).toBe(false);
    expect(first(row(80, { in_queue: true }))).toBe(true);
  });

  test("an empty page that is not the last vouches for nothing", () => {
    const empty = olderPageScope(WS, { at: 100, inclusive: false }, { isDone: false, reached: null });
    expect([99, 50].map((t) => empty(row(t)))).toEqual([false, false]);
  });
});
