// What Delete now does before it asks (store/temporaryReview): one read, the rows compared by what they say, and a short line for every
// reason no dialog opens. The pill and the phone's sheet both call startDeleteNow, so this is the one function both go through.
import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { __temporarySimSlots, releaseDeleteWitness } from "../temporarySlice";
import { REVIEW_TIMEOUT_MS, putNewestPage, registerReviewWindow, reviewDeleteNow, reviewWords, startDeleteNow, type ReviewRead } from "../temporaryReview";

const ID = "k17temporaryconversationid000000";
const m = (id: string, timestamp: number, content = id, over: Record<string, unknown> = {}) => ({ _id: id, timestamp, role: "assistant", content, ...over }) as any;
const st = () => useInboxStore.getState();
const read = (page: any[], over: Partial<ReviewRead> = {}): ReviewRead => ({ page, has_more_above: false, message_count: page.length, transcript_revision: 0, tail_signature: `${page.length}.sig`, ...over });
let off: Array<() => void> = [];
let put: ReviewRead[] = [];
let shown: any[] = [];
const window = (answer: () => Promise<ReviewRead | null>) => { off.push(registerReviewWindow(ID, { read: answer, shown: () => shown, put: (r) => { put.push(r); shown = r.page; } })); };

beforeEach(() => {
  const slots = __temporarySimSlots(); slots.set(slots.fresh());
  off = []; put = []; shown = [];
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
