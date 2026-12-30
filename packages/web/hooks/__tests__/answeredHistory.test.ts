// An older page of the Answered view answers for the rows it sent and for the
// workspace's answers strictly between the oldest of them and the oldest the
// pages before it sent. Run through the real store: walking back keeps every
// card, a twin at a page's edge waits for the page that sends it, and a page
// brings back a card a live feed pruned earlier.
import { beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { type AnsweredWalk, applyOlderPage, liveReach, olderPageScope, startWalk, walkReachedBack } from "../../lib/decisions/answeredReads";
import { _releaseOlderAnswers } from "../../lib/decisions/answeredHeld";

const WS = "team:t1";
const id = (t: number, twin = "") => `d${t}${twin}`.padEnd(32, "x");
const row = (resolved_at: number, extra: Record<string, unknown> = {}) =>
  ({ _id: id(resolved_at), status: "answered", in_queue: false, team_workspace: WS, resolved_at, created_at: 0, question: "q", options: [], ...extra }) as any;
const page = (rows: any[], isDone = false) => ({ page: rows, isDone, continueCursor: "c" });
const s = () => useInboxStore.getState() as any;
const walkAt = (before: number): AnsweredWalk => ({ workspace: WS, before, cursor: null, upper: before, done: false });
const held = () => Object.keys(s().sessionDecisions).sort();

beforeEach(() => {
  useInboxStore.setState({ sessionDecisions: {}, pending: {} } as any);
  _releaseOlderAnswers();
});

describe("olderPageScope", () => {
  const first = olderPageScope(WS, 100, page([row(90), row(60)]));

  test("a page answers for what it sent and for the answers strictly between its oldest and where the last page stopped", () => {
    expect([100, 99, 61, 60, 59].map((t) => first(row(t, { _id: id(t, "o") })))).toEqual([false, true, true, false, false]);
    expect(first(row(60))).toBe(true);
  });

  test("the last page answers for everything older", () => {
    const last = olderPageScope(WS, 20, page([row(10)], true));
    expect([20, 10, 5, 1].map((t) => last(row(t, { _id: id(t, "o") })))).toEqual([false, true, true, true]);
  });

  test("never another workspace's row or an open one; one the viewer was asked is the page's too, past the queue's day", () => {
    expect(first(row(80, { team_workspace: "team:t2" }))).toBe(false);
    expect(first(row(80, { status: "pending" }))).toBe(false);
    expect(first(row(80, { in_queue: true }))).toBe(true);
  });

  test("a page that sent nothing and is not the last answers for nothing", () => {
    const empty = olderPageScope(WS, 100, page([]));
    expect([99, 50].map((t) => empty(row(t)))).toEqual([false, false]);
  });
});

describe("walking back through the store", () => {
  test("every card of every page stays, the oldest of each too", () => {
    let w = walkAt(100);
    w = applyOlderPage(w, page([row(90), row(80), row(70), row(60)]));
    w = applyOlderPage(w, page([row(50), row(40)]));
    expect(held()).toEqual([40, 50, 60, 70, 80, 90].map((t) => id(t)));
    expect(walkReachedBack(w)).toBe(40);
  });

  test("a twin answered in the same millisecond as a page's oldest waits for the next page, which sends it", () => {
    let w = walkAt(100);
    w = applyOlderPage(w, page([row(90), row(60)]));
    w = applyOlderPage(w, page([row(60, { _id: id(60, "b") }), row(40)]));
    expect(held()).toEqual([id(40), id(60), id(60, "b"), id(90)].sort());
  });

  test("a card the page range no longer holds goes; one at the range's edge waits", () => {
    s().syncTable("sessionDecisions", [row(85), row(60, { _id: id(60, "o") })], { isDelta: true });
    applyOlderPage(walkAt(100), page([row(90), row(60)]));
    expect(held()).toEqual([id(60), id(60, "o"), id(90)].sort());
  });

  test("a page brings back a card a live feed pruned earlier", () => {
    s().syncTable("sessionDecisions", [row(70)], { isDelta: true });
    s().syncTable("sessionDecisions", [], { isDelta: true, pruneAbsentScope: () => true });
    expect(held()).toEqual([]);
    applyOlderPage(walkAt(100), page([row(70)]));
    expect(held()).toEqual([id(70)]);
  });
});

describe("where the walk starts", () => {
  const DAY = 86_400_000;
  const NOW = 1_800_000_000_000;

  test("a live push that holds its whole week leaves the walk the week's edge", () => {
    const reach = liveReach({ rows: [row(NOW - DAY)], capped: false });
    expect(reach).toBe(-Infinity);
    expect(startWalk(WS, NOW, reach).before).toBeLessThan(NOW - 6 * DAY);
  });

  test("a capped one leaves it its oldest answer, that millisecond included, whatever open rows it sent", () => {
    const reach = liveReach({ rows: [row(NOW - DAY), row(NOW - 3 * DAY), row(0, { _id: id(1), status: "pending", created_at: NOW - 9 * DAY })], capped: true });
    expect(startWalk(WS, NOW, reach).before).toBe(NOW - 3 * DAY + 1);
  });

  test("a capped one that sent no answer leaves it everything, and an answer that lands while the first page reads stays", () => {
    const w = startWalk(WS, NOW, liveReach({ rows: [], capped: true }));
    expect(w.before).toBeGreaterThan(NOW);
    s().syncTable("sessionDecisions", [row(NOW)], { isDelta: true });
    applyOlderPage(w, page([row(NOW - DAY), row(NOW - 2 * DAY)]));
    expect(held()).toContain(id(NOW));
  });
});
