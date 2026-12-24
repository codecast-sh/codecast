// What Delete now does before it asks (store/temporaryReview): one read, the rows compared by what they say, and a short line for every
// reason no dialog opens. The pill and the phone's sheet both call startDeleteNow, so this is the one function both go through.
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { __temporarySimSlots, releaseDeleteWitness } from "../temporarySlice";
import { REVIEW_TIMEOUT_MS, judgeRead, oldestHeldRow, putNewestPage, registerReviewWindow, reviewDeleteNow, reviewWords, startDeleteNow, type ReviewRead } from "../temporaryReview";

const ID = "k17temporaryconversationid000000";
const m = (id: string, timestamp: number, content = id, over: Record<string, unknown> = {}) => ({ _id: id, timestamp, role: "assistant", content, ...over }) as any;
const st = () => useInboxStore.getState();
const read = (page: any[], over: Partial<ReviewRead> = {}): ReviewRead => ({ page, has_more_above: false, message_count: page.length, transcript_revision: 0, tail_signature: `${page.length}.sig`, ...over });
let off: Array<() => void> = [];
let put: ReviewRead[] = [];
let shown: any[] = [];
let above: boolean | undefined;
const window = (answer: () => Promise<ReviewRead | null>) => { off.push(registerReviewWindow(ID, { read: answer, shown: () => shown, put: (r) => { put.push(r); shown = r.page; }, ...(above === undefined ? {} : { hasMoreAbove: () => above! }) })); };

beforeEach(() => {
  const slots = __temporarySimSlots(); slots.set(slots.fresh());
  off = []; put = []; shown = []; above = undefined;
  useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: 1, rev: 3 } }, messages: {}, pagination: {} } as any);
});
afterEach(() => { for (const f of off) f(); });

describe("the review before Delete now", () => {
  it("every row of the newest page is on screen with the same content: ready, and it names the three values of the read", async () => {
    shown = [m("a", 1), m("b", 2)];
    window(async () => read([m("a", 1), m("b", 2)], { message_count: 7, transcript_revision: 2, tail_signature: "2.xyz" }));
    expect(await reviewDeleteNow(ID)).toEqual({ status: "ready", witness: { messages: 7, transcript: 2, tail: "2.xyz" } });
    expect(put).toEqual([]);
  });

  it("a session mounted twice asks the window mounted last, and the one before it again once that unmounts", async () => {
    shown = [m("a", 1)];
    window(async () => read([m("a", 1)], { message_count: 1, tail_signature: "first" }));
    window(async () => read([m("a", 1)], { message_count: 1, tail_signature: "second" }));
    const tail = async () => { const r = await reviewDeleteNow(ID); return r.status === "ready" ? r.witness.tail : r.status; };
    expect(await tail()).toBe("second");
    off.pop()!();
    expect(await tail()).toBe("first");
  });

  it("a row the window lacks or shows differently is put on screen and no dialog opens: loaded", async () => {
    shown = [m("a", 1), m("b", 2, "no ")];
    window(async () => read([m("a", 1), m("b", 2, "yes"), m("c", 3)]));
    expect(await reviewDeleteNow(ID)).toEqual({ status: "loaded" });
    expect(put).toHaveLength(1);
    // The next press reads again and, with the rows on screen, is ready.
    expect((await reviewDeleteNow(ID)).status).toBe("ready");
  });

  it("a row only the window has (the server dropped it) and one it wrote and the server has not echoed are no reason to refuse", async () => {
    shown = [m("a", 1), m("gone", 2), m("mine", 3, "unsent", { _isOptimistic: true })];
    window(async () => read([m("a", 1)]));
    expect((await reviewDeleteNow(ID)).status).toBe("ready");
  });

  it("no window mounted, a failed read, nothing back, a malformed answer and a read that never comes are all 'needs a connection'", async () => {
    expect(await reviewDeleteNow(ID)).toEqual({ status: "offline" });
    window(async () => { throw new Error("offline"); });
    expect(await reviewDeleteNow(ID)).toEqual({ status: "offline" });
    for (const f of off) f(); off = [];
    window(async () => null);
    expect(await reviewDeleteNow(ID)).toEqual({ status: "offline" });
    for (const f of off) f(); off = [];
    window(async () => ({ page: "x" }) as any);
    expect(await reviewDeleteNow(ID)).toEqual({ status: "offline" });
    for (const f of off) f(); off = [];
    jest.useFakeTimers();
    try {
      window(() => new Promise<ReviewRead | null>(() => {}));
      const pending = reviewDeleteNow(ID);
      jest.advanceTimersByTime(REVIEW_TIMEOUT_MS + 1);
      expect(await pending).toEqual({ status: "offline" });
    } finally { jest.useRealTimers(); }
  });

  it("a session the server cannot sign (more rows inside two minutes than a page) is told as a burst, and nothing opens", async () => {
    shown = [m("a", 1)];
    window(async () => read([m("a", 1)], { tail_signature: null }));
    expect(await reviewDeleteNow(ID)).toEqual({ status: "burst" });
  });

  it("presses while a read is out share it: one read", async () => {
    let reads = 0;
    let release!: () => void;
    window(() => { reads++; return new Promise<ReviewRead>((r) => { release = () => r(read([])); }); });
    const first = reviewDeleteNow(ID);
    const second = reviewDeleteNow(ID);
    release();
    expect(await first).toEqual(await second);
    expect(reads).toBe(1);
  });

  it("startDeleteNow holds the read's values for the press and says nothing; otherwise it answers the one short line", async () => {
    shown = [m("a", 1)];
    window(async () => read([m("a", 1)], { message_count: 5, transcript_revision: 1, tail_signature: "1.s" }));
    expect(await startDeleteNow(ID)).toBeNull();
    expect(__temporarySimSlots().get().heldDelete.get(ID)).toMatchObject({ rev: 3, messages: 5, transcript: 1, tail: "1.s" });
    releaseDeleteWitness(ID);
    shown = [];
    expect(await startDeleteNow(ID)).toBe(reviewWords({ status: "loaded" }));
    expect(__temporarySimSlots().get().heldDelete.has(ID)).toBe(false);
    expect(reviewWords({ status: "offline" })).toBe("Delete now needs a connection");
  });
});

describe("putting the newest page on screen", () => {
  it("is added to the window when the read compared the window with it, and replaces it when it did not (the rows between were never read)", () => {
    useInboxStore.setState({ messages: { [ID]: [m("a", 1), m("b", 2)] } } as any);
    putNewestPage(ID, read([m("b", 2), m("c", 3)]), true);
    expect((st().messages[ID] ?? []).map((r: any) => r._id)).toEqual(["a", "b", "c"]);
    useInboxStore.setState({ messages: { [ID]: [m("old", 1)] } } as any);
    putNewestPage(ID, read([m("x", 50), m("y", 60)], { has_more_above: true }), false);
    expect((st().messages[ID] ?? []).map((r: any) => r._id)).toEqual(["x", "y"]);
  });
});

// A message dated before every row a window loaded lands after it did: the read returns only the rows from the window's oldest on, which
// match, so only `range.older` tells the window it never saw the whole session (the server's side: temporarySessions.range.test.ts).
describe("a row older than the window's oldest", () => {
  const rangeOf = (older: boolean, rows: any[] = []) => ({ rows, complete: true, older, from: 1 });
  it("replaces a window that says nothing is above it, and leaves one that says there is", () => {
    const shownRows = [m("a", 1), m("b", 2)];
    const r = read([m("a", 1), m("b", 2)], { range: rangeOf(true) });
    expect(judgeRead(shownRows, r, false)).toBe("replace");
    expect(judgeRead(shownRows, r, true)).toBe("same");
    expect(judgeRead(shownRows, r)).toBe("same");
    expect(judgeRead(shownRows, read([m("a", 1), m("b", 2)], { range: rangeOf(false) }), false)).toBe("same");
  });
  it("reaches the window through the review: the page replaces it, with 'load older' behind it, and the next press is ready", async () => {
    shown = [m("a", 1), m("b", 2)];
    above = false;
    const answer = () => read([m("a", 1), m("b", 2)], { range: rangeOf(true) });
    window(async () => answer());
    expect(await reviewDeleteNow(ID)).toEqual({ status: "loaded" });
    expect(put).toHaveLength(1);
    // The window now says there are older rows, as the page it holds does.
    above = true;
    expect((await reviewDeleteNow(ID)).status).toBe("ready");
  });
  it("puts the page on screen with older rows behind it, though the page itself does not say so", () => {
    useInboxStore.setState({ messages: { [ID]: [m("a", 1)] }, pagination: {} } as any);
    putNewestPage(ID, read([m("x", 50), m("y", 60)], { has_more_above: false, range: rangeOf(true) }), false);
    expect(st().pagination[ID]?.hasMoreAbove).toBe(true);
  });
});

// `from` names the window's oldest row in the server's order, which is not always its first: a page added later lands below the rows of its
// time that were already there.
describe("the row a window names as its oldest", () => {
  it("is the one of the oldest time the server reads first, whichever place the window gives it", () => {
    const row = (id: string, timestamp: number, created: number, over: Record<string, unknown> = {}) => m(id, timestamp, id, { _creationTime: created, ...over });
    const window = [row("6", 100, 6), row("7", 100, 7), row("10", 100, 10), row("4", 100, 4), row("5", 100, 5), row("later", 200, 1)];
    expect(oldestHeldRow(window)?._id).toBe("4");
    // A row the window wrote is not the server's, and a row with no creation time (an older cache) falls back to the first.
    expect(oldestHeldRow([row("mine", 50, 1, { _isOptimistic: true }), ...window])?._id).toBe("4");
    expect(oldestHeldRow([m("p", 100), m("q", 100)])?._id).toBe("p");
    expect(oldestHeldRow([])).toBeUndefined();
  });
});
