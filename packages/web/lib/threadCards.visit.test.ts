import { describe, expect, test } from "bun:test";
import { arrangeVisit, newVisit, readerFold, READER_TAIL, type ThreadCardModel } from "./threadCards";

// The Threads page is one stable list per visit of what the reader has not
// read, and nothing the reader does moves a thread.

const T0 = 1_700_000_000_000;

function card(id: string, over: Partial<ThreadCardModel> = {}, readAt = T0): ThreadCardModel {
  return {
    id,
    kind: "task",
    chip: "task",
    activityAt: T0,
    unread: 0,
    href: `/tasks/${id}`,
    source: { _id: id, kind: "task", root_key: id, last_activity_at: T0, last_read_at: readAt, updated_at: T0, unread: over.unread ?? 0 } as any,
    ...over,
  };
}

const ids = (cs: ThreadCardModel[]) => cs.map((c) => c.id);

describe("arrangeVisit", () => {
  test("first pass: only unread threads are listed, newest first; read ones of any age are not", () => {
    const v = newVisit();
    const out = arrangeVisit(v, [card("a", { unread: 1 }), card("b"), card("c", { unread: 2, activityAt: T0 - 30 * 86_400_000 }), card("d")]);
    expect(ids(out)).toEqual(["a", "c"]);
  });

  test("reading or answering a thread moves nothing, even as its activity jumps", () => {
    const v = newVisit();
    arrangeVisit(v, [card("a", { unread: 1 }), card("b", { unread: 1 }), card("c")]);
    // b is read and answered: unread 0, newest activity, sorted first by the source.
    const out = arrangeVisit(v, [card("b", { activityAt: T0 + 5000 }), card("a"), card("c")]);
    expect(ids(out)).toEqual(["a", "b"]);
  });

  test("a read thread leaves on the next visit", () => {
    arrangeVisit(newVisit(), [card("a", { unread: 1 }), card("b", { unread: 1 })]);
    expect(ids(arrangeVisit(newVisit(), [card("a"), card("b", { unread: 1 })]))).toEqual(["b"]);
  });

  test("a thread that leaves the source mid visit keeps its place", () => {
    const v = newVisit();
    arrangeVisit(v, [card("a", { unread: 1 }), card("b", { unread: 1 })]);
    expect(ids(arrangeVisit(v, [card("b")]))).toEqual(["a", "b"]);
  });

  test("an unread arrival lands on top; a read one never joins", () => {
    const v = newVisit();
    arrangeVisit(v, [card("a", { unread: 1 }), card("b")]);
    const out = arrangeVisit(v, [card("x", { unread: 1 }), card("y", { unread: 1 }), card("a", { unread: 1 }), card("b"), card("old")]);
    expect(ids(out)).toEqual(["x", "y", "a"]);
  });

  test("an older unread page joins the bottom, newest first, while news still lands on top", () => {
    const v = newVisit();
    // The first pass holds an unread channel group last active 90 days ago:
    // not a paged row, so it says nothing about where older pages start.
    const channel = card("channel", { kind: "channel", chip: "chat", unread: 1, activityAt: T0 - 90 * 86_400_000 });
    const page1 = [card("new1", { unread: 1, activityAt: T0 }), card("new2", { unread: 1, activityAt: T0 - 1000 })];
    arrangeVisit(v, [...page1, channel], T0 - 1000);
    const older = [card("old1", { unread: 1, activityAt: T0 - 5000 }), card("old2", { unread: 1, activityAt: T0 - 9000 })];
    expect(ids(arrangeVisit(v, [...page1, ...older, channel], T0 - 9000))).toEqual(["new1", "new2", "channel", "old1", "old2"]);
    const out = arrangeVisit(v, [card("news", { unread: 1, activityAt: T0 + 1000 }), ...page1, ...older, channel], T0 - 9000);
    expect(ids(out)).toEqual(["news", "new1", "new2", "channel", "old1", "old2"]);
  });

  test("before the feed has answered, a newcomer is news", () => {
    const v = newVisit();
    arrangeVisit(v, [card("cached", { unread: 1, activityAt: T0 })]);
    expect(ids(arrangeVisit(v, [card("cached", { unread: 1 }), card("older", { unread: 1, activityAt: T0 - 5000 })]))).toEqual(["older", "cached"]);
  });

  test("the opening list puts what waits on the viewer first; reading it moves nothing", () => {
    const v = newVisit();
    const opened = arrangeVisit(v, [card("activity", { unread: 3 }), card("dmA", { unread: 1, forYou: true }), card("dmB", { unread: 1, forYou: true })]);
    expect(ids(opened)).toEqual(["dmA", "dmB", "activity"]);
    const afterReadingA = arrangeVisit(v, [card("activity", { unread: 3 }), card("dmA", { forYou: true }), card("dmB", { unread: 1, forYou: true })]);
    expect(ids(afterReadingA)).toEqual(["dmA", "dmB", "activity"]);
    // An arrival that only shows activity still lands on top.
    expect(ids(arrangeVisit(v, [card("new", { unread: 1 }), card("dmB", { unread: 1, forYou: true })]))[0]).toBe("new");
  });

  test("the unread boundary is the one the visit first saw", () => {
    const v = newVisit();
    arrangeVisit(v, [card("a", { unread: 1 }, T0 - 100)]);
    arrangeVisit(v, [card("a", {}, T0)]);
    expect(v.readAt.get("a")).toBe(T0 - 100);
  });
});

describe("readerFold", () => {
  test("with news: the new items and one earlier for context", () => {
    expect(readerFold([1, 2, 3, 4, 5, 6], 4)).toEqual({ hidden: 3, firstNew: 4 });
  });

  test("with nothing new: the newest few", () => {
    expect(readerFold([1, 2, 3, 4, 5, 6], 10)).toEqual({ hidden: 6 - READER_TAIL, firstNew: -1 });
    expect(readerFold([1, 2], 10).hidden).toBe(0);
  });

  test("no boundary (a session) folds to the newest few with no divider", () => {
    expect(readerFold([1, 2, 3, 4, 5], 0)).toEqual({ hidden: 5 - READER_TAIL, firstNew: -1 });
  });

  test("undefined is not a reader: everything shows", () => {
    expect(readerFold([1, 2, 3, 4, 5], undefined)).toEqual({ hidden: 0, firstNew: -1 });
  });
});

describe("answered threads", () => {
  test("a thread whose newest reply is the viewer's own shows no stale unread", async () => {
    const { serverCards, cardsForChip } = await import("./threadCards");
    const row = (id: string, user_id: string, author_kind?: "agent") =>
      ({ _id: id, kind: "task", root_key: id, last_activity_at: T0, last_read_at: 0, updated_at: T0, unread: 2, last_reply: { _id: "m", created_at: T0, preview: "", user_id, author_kind } }) as any;
    const cards = serverCards([row("mine", "u_me"), row("theirs", "u_other"), row("agent", "u_me", "agent")], () => undefined, () => undefined, () => undefined, "u_me");
    expect(cards.map((c) => [c.id, c.unread])).toEqual([["mine", 0], ["theirs", 2], ["agent", 2]]);
    expect(cardsForChip(cards, "all", false)).toHaveLength(3);
  });
});
