import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { carriedNotes, earlierOverviews, isOverviewNote, localOnlyNotes, overviewItem } from "../../lib/planReviewNotes";
import type { PendingComment } from "../../lib/quoteFormat";

// A plan under review keeps its rail notes on the server (lib/planReviewNotes, convex plan_notes), whatever the
// person's quote_drafts preference says, and takes its card's answer through one action that paints at once.

const PLAN = "p57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DOC = "jd7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OTHER_DOC = "jd7ccccccccccccccccccccccccccccc";
const KEY = `doc:${DOC}`;
const owner = Symbol("plan-review-notes-test");
let sent: Array<{ action: string; args: any[] }> = [];

const note = (id: string, over: Partial<PendingComment> = {}): PendingComment => ({ id, messageId: KEY, blockIndex: 2, quote: "Step 2: ship it", body: "", createdAt: 7, ...over });
const writes = () => sent.filter((d) => d.action === "savePlanNotes" || d.action === "removePlanNotes" || d.action === "saveQuoteDrafts" || d.action === "removeQuoteDrafts");

function underReview(round = 2) {
  useInboxStore.setState({
    plans: { [PLAN]: { _id: PLAN, doc_id: DOC } },
    sessionDecisions: { sd1: { _id: "sd1", status: "pending", conversation_id: "k17x", plan_review: { plan_id: PLAN, round, hash: "h2" } } },
  } as any);
}

beforeEach(() => {
  sent = [];
  useInboxStore.setState({ reviewComments: {}, plans: {}, sessionDecisions: {} } as any);
  useInboxStore.getState()._setDispatch(async (action: string, args: any[]) => { sent.push({ action, args }); return null; }, { owner });
  const cs = useInboxStore.getState().clientState as any;
  useInboxStore.setState({ clientState: { ...cs, ui: { ...(cs?.ui ?? {}), quote_drafts: false } } } as any);
});
afterEach(() => useInboxStore.getState()._clearDispatch(owner));

describe("notes on a plan under review", () => {
  it("each write saves the note with the open round, with the quote preference off", () => {
    underReview(2);
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a"));
    s.commitReviewComment(KEY, "a", "split this step");
    const saves = writes().filter((d) => d.action === "savePlanNotes");
    expect(saves).toHaveLength(2);
    expect(saves[0].args).toEqual([PLAN, [{ client_id: "a", round: 2, quote: "Step 2: ship it", body: "", block_index: 2, created_at: 7, updated_at: 7, rev: 0, writer: expect.any(String) }]]);
    expect(saves[1].args[1][0]).toMatchObject({ client_id: "a", body: "split this step", round: 2 });
  });

  it("removing a note drops its record, and a bulk clear of the batch drops none", () => {
    underReview();
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a"));
    s.addReviewComment(KEY, note("b", { blockIndex: 3 }));
    s.removeReviewComment(KEY, "a");
    s.clearReviewComments(KEY);
    // The generic send of a document's notes ends with a clear (DocReviewBar): the server keeps a waiting plan's unsent notes, so the next press still carries them.
    expect(useInboxStore.getState().reviewComments[KEY]).toBeUndefined();
    expect(writes().filter((d) => d.action === "removePlanNotes").map((d) => d.args[0])).toEqual([["a"]]);
  });

  it("a note on another document, or a plan nobody asked to review, stays local", () => {
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a"));
    underReview();
    s.addReviewComment(`doc:${OTHER_DOC}`, note("b", { messageId: `doc:${OTHER_DOC}` }));
    expect(writes()).toEqual([]);
  });

  it("a picture or a page pin on a plan stays local", () => {
    underReview();
    useInboxStore.getState().addReviewComment(KEY, note("img", { image: { storageId: "st", point: { x: 1, y: 1 }, width: 2, height: 2 } as any }));
    expect(writes()).toEqual([]);
  });
});

describe("a note knows the round it was written on", () => {
  it("is stamped when it is written and goes to the server under that round after a newer one opens", () => {
    underReview(1);
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a"));
    s.addReviewComment(KEY, overviewItem(PLAN, 1, KEY, "smaller steps", 9));
    expect(useInboxStore.getState().reviewComments[KEY]?.map((c) => [c.id, c.round])).toEqual([["a", 1], [`overview:${PLAN}:1`, 1]]);
    underReview(2);
    useInboxStore.getState().commitReviewComment(KEY, "a", "split this step");
    expect(writes().filter((d) => d.action === "savePlanNotes").at(-1)?.args[1][0]).toMatchObject({ client_id: "a", round: 1, body: "split this step" });
    // The press carries the batch as it was written: round 1's comment as round 1's, under its own id, a note written now as round 2's.
    useInboxStore.getState().addReviewComment(KEY, note("b", { blockIndex: 3 }));
    expect(carriedNotes(useInboxStore.getState().reviewComments[KEY], 2).map((n) => [n.client_id, n.round])).toEqual([["a", 1], [`overview:${PLAN}:1`, 1], ["b", 2]]);
  });

  it("a comment kept before notes carried a round is read as the round its id names", () => {
    const legacy: PendingComment = { ...overviewItem(PLAN, 1, KEY, "old", 3) };
    delete legacy.round;
    expect(earlierOverviews([legacy, overviewItem(PLAN, 2, KEY, "now", 4)], 2).map((c) => c.id)).toEqual([`overview:${PLAN}:1`]);
    expect(carriedNotes([legacy], 2)[0]).toMatchObject({ client_id: `overview:${PLAN}:1`, round: 1 });
  });

  it("the server's note comes into the batch with its round", () => {
    underReview(2);
    useInboxStore.getState().hydratePlanNotes(KEY, [{ client_id: "x", author_id: "me", round: 1, quote: "q", body: "b", block_index: 1, created_at: 3, updated_at: 3 } as any], "me");
    expect(useInboxStore.getState().reviewComments[KEY]?.[0]).toMatchObject({ id: "x", round: 1 });
  });
});

describe("the server's notes", () => {
  const row = (id: string, over: Record<string, unknown> = {}) => ({ client_id: id, author_id: "me", round: 1, quote: "q", body: "b", block_index: 1, created_at: 3, ...over });

  it("come into the batch, a sent one leaves it, and one removed elsewhere leaves it", () => {
    const s = useInboxStore.getState();
    s.hydratePlanNotes(KEY, [row("a"), row("b"), row("x", { author_id: "other" })] as any, "me");
    expect((useInboxStore.getState().reviewComments[KEY] ?? []).map((c) => c.id)).toEqual(["a", "b"]);
    s.hydratePlanNotes(KEY, [row("a"), row("b", { sent_at: 9 })] as any, "me");
    expect((useInboxStore.getState().reviewComments[KEY] ?? []).map((c) => c.id)).toEqual(["a"]);
    s.hydratePlanNotes(KEY, [], "me");
    expect(useInboxStore.getState().reviewComments[KEY]).toBeUndefined();
  });

  it("a newer text from another device replaces this one, unless it is being edited here", () => {
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a", { body: "mine", createdAt: 7, updatedAt: 10 }));
    s.hydratePlanNotes(KEY, [row("a", { body: "older", updated_at: 9 })] as any, "me");
    expect(useInboxStore.getState().reviewComments[KEY]?.[0]?.body).toBe("mine");
    s.setReviewEditingId("a");
    s.hydratePlanNotes(KEY, [row("a", { body: "typed elsewhere", updated_at: 20 })] as any, "me");
    expect(useInboxStore.getState().reviewComments[KEY]?.[0]?.body).toBe("mine");
    s.setReviewEditingId(null);
    s.hydratePlanNotes(KEY, [row("a", { body: "typed elsewhere", updated_at: 20 })] as any, "me");
    expect(useInboxStore.getState().reviewComments[KEY]?.[0]).toMatchObject({ body: "typed elsewhere", updatedAt: 20 });
  });

  it("never overwrite a note this device wrote, and never drop one the server has not seen", () => {
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("local", { body: "mine" }));
    s.hydratePlanNotes(KEY, [row("a")] as any, "me");
    expect((useInboxStore.getState().reviewComments[KEY] ?? []).map((c) => c.id)).toEqual(["local", "a"]);
    s.hydratePlanNotes(KEY, [row("local", { body: "older" }), row("a")] as any, "me");
    expect(useInboxStore.getState().reviewComments[KEY]?.find((c) => c.id === "local")?.body).toBe("mine");
  });
});

describe("a note this device wrote", () => {
  it("is uploaded once the server lacks it, and dropped once the server held it and no longer does", () => {
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("mine"));
    expect(localOnlyNotes(useInboxStore.getState().reviewComments[KEY], []).map((c) => c.id)).toEqual(["mine"]);
    const echo = { client_id: "mine", author_id: "me", round: 1, quote: "q", body: "", block_index: 2, created_at: 7 };
    s.hydratePlanNotes(KEY, [echo] as any, "me");
    expect(localOnlyNotes(useInboxStore.getState().reviewComments[KEY], [echo] as any)).toEqual([]);
    s.hydratePlanNotes(KEY, [], "me");
    expect(useInboxStore.getState().reviewComments[KEY]).toBeUndefined();
  });
});

describe("answering the card", () => {
  it("paints the answer at once and dispatches the plan answer, not the generic one", async () => {
    underReview();
    void useInboxStore.getState().answerPlanReview("sd1", "approve", "h2");
    const row = (useInboxStore.getState().sessionDecisions as any).sd1;
    expect(row).toMatchObject({ status: "answered", answer_index: 0 });
    await Promise.resolve();
    expect(sent.some((d) => d.action === "answerPlanReview" && d.args[0] === "sd1" && d.args[1] === "approve" && d.args[2] === "h2")).toBe(true);
    expect(sent.some((d) => d.action === "answerDecision")).toBe(false);
  });

  it("carries the window's notes in the same dispatch, with the time their writer stamped", async () => {
    underReview();
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a", { body: "split", updatedAt: 42 }));
    const notes = carriedNotes(useInboxStore.getState().reviewComments[KEY], 2);
    void s.answerPlanReview("sd1", "changes", "h2", notes);
    await Promise.resolve();
    const press = sent.find((d) => d.action === "answerPlanReview");
    expect(press?.args[3]).toEqual([{ client_id: "a", round: 2, quote: "Step 2: ship it", body: "split", block_index: 2, created_at: 7, updated_at: 42, rev: 0, writer: expect.any(String) }]);
  });

  it("a comment on the whole plan is an ordinary note with no quote and a fixed id", () => {
    underReview(2);
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, overviewItem(PLAN, 2, KEY, "overall: smaller steps", 5));
    const save = writes().find((d) => d.action === "savePlanNotes");
    expect(save?.args[1][0]).toEqual({ client_id: `overview:${PLAN}:2`, round: 2, quote: "", body: "overall: smaller steps", block_index: -1, created_at: 5, updated_at: 5, rev: 0, writer: expect.any(String) });
    expect(isOverviewNote(useInboxStore.getState().reviewComments[KEY]![0])).toBe(true);
  });

  it("takes a refused press back", () => {
    underReview();
    void useInboxStore.getState().answerPlanReview("sd1", "changes", "h2");
    useInboxStore.getState().unpaintPlanAnswer("sd1");
    expect((useInboxStore.getState().sessionDecisions as any).sd1).toMatchObject({ status: "pending" });
  });
});

describe("two windows of one person, told apart by revisions and never by their clocks", () => {
  const row = (id: string, over: Record<string, unknown> = {}) => ({ client_id: id, author_id: "me", round: 1, quote: "Step 2: ship it", body: "b", block_index: 2, created_at: 3, updated_at: 3, rev: 1, writer: "other-window", ...over });
  const only = () => useInboxStore.getState().reviewComments[KEY]?.[0];

  it("takes the server's text when its revision is higher and nothing of this window's is on its way, whatever the clocks say", () => {
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a", { body: "old", updatedAt: 1000, rev: 1 }));
    s.hydratePlanNotes(KEY, [row("a", { body: "typed on the other device", updated_at: 5, rev: 2 })] as any, "me");
    expect(only()).toMatchObject({ body: "typed on the other device", rev: 2 });
  });

  it("keeps the text of an edit still on its way, and saves it on the revision it was built on", () => {
    underReview(1);
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a", { body: "old", rev: 1 }));
    s.commitReviewComment(KEY, "a", "mine, newer");
    expect(only()?.dirty).toBe(true);
    s.hydratePlanNotes(KEY, [row("a", { body: "typed on the other device", rev: 2 })] as any, "me");
    expect(only()?.body).toBe("mine, newer");
    const save = writes().filter((d) => d.action === "savePlanNotes").pop();
    expect(save?.args[1][0]).toMatchObject({ client_id: "a", body: "mine, newer", rev: 1 });
  });

  it("takes the other window's text once the server holds this window's as a note of its own", () => {
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a", { body: "mine, newer", rev: 1, dirty: true }));
    s.hydratePlanNotes(KEY, [row("a", { body: "typed on the other device", rev: 2 }), row("a~win2", { body: "mine, newer", rev: 1 })] as any, "me");
    expect(useInboxStore.getState().reviewComments[KEY]?.map((c) => [c.id, c.body])).toEqual([["a", "typed on the other device"], ["a~win2", "mine, newer"]]);
  });

  it("is settled when the server holds the same words: the revision is adopted and the note is no longer on its way", () => {
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a", { body: "same", rev: 1, dirty: true }));
    s.hydratePlanNotes(KEY, [row("a", { body: "same", rev: 2 })] as any, "me");
    expect(only()).toMatchObject({ body: "same", rev: 2 });
    expect(only()?.dirty).toBeUndefined();
  });

  it("never replaces the text being typed here", () => {
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a", { body: "typing", rev: 1 }));
    s.setReviewEditingId("a");
    s.hydratePlanNotes(KEY, [row("a", { body: "typed elsewhere", rev: 2 })] as any, "me");
    expect(only()?.body).toBe("typing");
    s.setReviewEditingId(null);
  });

  it("sends its own writer with every note, the same one from one window", () => {
    underReview(1);
    const s = useInboxStore.getState();
    s.addReviewComment(KEY, note("a"));
    s.addReviewComment(KEY, note("b", { quote: "Other" }));
    const writers = writes().filter((d) => d.action === "savePlanNotes").map((d) => d.args[1][0].writer);
    expect(writers).toHaveLength(2);
    expect(new Set(writers).size).toBe(1);
    expect(typeof writers[0]).toBe("string");
  });
});
