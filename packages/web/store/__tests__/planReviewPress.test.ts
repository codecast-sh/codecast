import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { DispatchNotWiredError } from "../mutativeMiddleware";
import { makeDispatchBinding } from "../../lib/dispatchBinding";
import { pressPlanCard, planSendableCount } from "../../lib/planReviewPress";
import type { PendingComment } from "../../lib/quoteFormat";

// The press takes the window's notes out of the rail in the same paint and only a settled answer keeps them out: a refusal,
// a press another device won and a press that did not go through give them back as they were written.

const PLAN = "p57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DOC = "jd7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const KEY = `doc:${DOC}`;
const owner = Symbol("plan-review-press-test");
let sent: Array<{ action: string; args: any[] }> = [];
const realAnswer = useInboxStore.getState().answerPlanReview;
let reply: (action: string) => Promise<unknown> = async () => ({ ok: true });

const note = (id: string, over: Partial<PendingComment> = {}): PendingComment => ({ id, messageId: KEY, blockIndex: 2, quote: "Step 2: ship it", body: "split", createdAt: 7, ...over });
const rail = () => (useInboxStore.getState().reviewComments[KEY] ?? []).map((c) => c.id);
const press = (verdict: "approve" | "changes" = "changes") => pressPlanCard({ decisionId: "sd1", verdict, hash: "h2", key: KEY, round: 2 });

beforeEach(() => {
  sent = [];
  reply = async () => ({ ok: true });
  useInboxStore.setState({
    answerPlanReview: realAnswer,
    reviewComments: {},
    plans: { [PLAN]: { _id: PLAN, doc_id: DOC } },
    sessionDecisions: { sd1: { _id: "sd1", status: "pending", conversation_id: "k17x", plan_review: { plan_id: PLAN, round: 2, hash: "h2" } } },
  } as any);
  // The app's own binding: what a refused press took is put back where every send passes.
  useInboxStore.getState()._setDispatch(makeDispatchBinding(async ({ action, args }) => { sent.push({ action, args }); return action === "answerPlanReview" ? reply(action) : null; }), { owner });
  useInboxStore.getState().addReviewComment(KEY, note("a"));
  useInboxStore.getState().addReviewComment(KEY, note("b", { quote: "", body: "overall" }));
});
afterEach(() => useInboxStore.getState()._clearDispatch(owner));

describe("pressing a plan's card", () => {
  it("takes the notes out of the rail in the same paint and sends them with the press, without a removal of their server copies", async () => {
    const pending = press();
    expect(rail()).toEqual([]);
    expect(await pending).toBeNull();
    const answer = sent.find((d) => d.action === "answerPlanReview");
    expect((answer?.args[3] as any[]).map((n) => n.client_id).sort()).toEqual(["a", "b"]);
    expect(sent.some((d) => d.action === "removePlanNotes")).toBe(false);
    expect(rail()).toEqual([]);
  });

  it("gives the notes back when the server refuses the press, and says why", async () => {
    reply = async () => ({ refused: "superseded", round: 3 });
    expect(await press()).toEqual({ kind: "superseded", round: 3 });
    expect(rail().sort()).toEqual(["a", "b"]);
    expect((useInboxStore.getState().sessionDecisions as any).sd1.status).toBe("pending");
  });

  it("gives the notes back when another device's press won, as the notes it did not carry are still this person's", async () => {
    // What the server sends for it (convex answerPlanReview): the card was answered already, no error.
    reply = async () => ({ already_resolved: true, status: "answered" });
    expect(await press("approve")).toBeNull();
    expect(rail().sort()).toEqual(["a", "b"]);
  });

  it("takes the paint off, gives the notes back and says it did not go through when the server answers with an error and no refusal kind", async () => {
    reply = async () => ({ error: "Unauthorized: not your decision" });
    expect(await press("approve")).toEqual({ kind: "failed" });
    expect(rail().sort()).toEqual(["a", "b"]);
    expect((useInboxStore.getState().sessionDecisions as any).sd1.status).toBe("pending");
  });

  it("gives the notes back when the press can never land, and tells the person it did not go through", async () => {
    useInboxStore.setState({ answerPlanReview: async () => { throw new Error("Uncaught Error: boom"); } } as any);
    expect(await press()).toEqual({ kind: "failed" });
    expect(rail().sort()).toEqual(["a", "b"]);
    expect((useInboxStore.getState().sessionDecisions as any).sd1.status).toBe("pending");
  });

  it("keeps the notes out while a press waits to be retried, as it carries them and the server keeps its copies", async () => {
    useInboxStore.setState({ answerPlanReview: async () => { throw new DispatchNotWiredError("answerPlanReview", true); } } as any);
    expect(await press()).toBeNull();
    expect(rail()).toEqual([]);
  });

  it("is not sent at all when it asks for changes and no note holds a quote or words", async () => {
    useInboxStore.getState().removeReviewComment(KEY, "a");
    useInboxStore.getState().removeReviewComment(KEY, "b");
    useInboxStore.getState().addReviewComment(KEY, note("blank", { quote: "", body: "  " }));
    expect(await press()).toEqual({ kind: "none" });
    expect(sent.some((d) => d.action === "answerPlanReview")).toBe(false);
    expect(rail()).toEqual(["blank"]);
  });

  it("counts for Request changes only the notes the server would take: not a picture, not a blank one", () => {
    const list = [note("a"), note("pic", { image: { storageId: "st", point: { x: 1, y: 1 }, width: 2, height: 2 } as any }), note("blank", { quote: "", body: " " })];
    expect(planSendableCount(list)).toBe(1);
    expect(planSendableCount(undefined)).toBe(0);
  });

  it("leaves a picture in the rail", async () => {
    useInboxStore.getState().addReviewComment(KEY, note("pic", { image: { storageId: "st", point: { x: 1, y: 1 }, width: 2, height: 2 } as any }));
    await press();
    expect(rail()).toEqual(["pic"]);
  });
});
