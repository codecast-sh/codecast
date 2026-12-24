// The bottom bar of a plan under review: the overview comment, the press that carries the window's notes, the round's
// hash the press names, every state a card can be in and a press that does not go through.
// Run through components/__tests__/planReviewBar.mount.test.ts.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLTextAreaElement: dom.window.HTMLTextAreaElement, MutationObserver: dom.window.MutationObserver, ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true });
afterAll(() => { dom.window.close(); restore(); });
const opened: string[] = [];
mock.module("../../../hooks/useOpenLinkedSession", () => ({ useOpenLinkedSession: () => (c: { _id: string }) => opened.push(c._id) }));
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { PlanReviewBar } = await import("../../PlanReviewBar");
const { planReviewOf } = await import("../../../lib/planReview");

const PLAN = "p57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KEY = "doc:jd7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const owner = Symbol("plan-review-bar");
let sent: Array<{ action: string; args: any[] }> = [];
let failWith: Error | null = null;

const card = (over: Record<string, unknown> = {}) => ({ _id: "sd1", status: "pending", conversation_id: "k17x", plan_review: { plan_id: PLAN, round: 2, hash: "h2" }, ...over });
const view = (over: Record<string, unknown> = {}) => planReviewOf([card(over) as any], PLAN)!;
const note = (id: string, body = "") => ({ id, messageId: KEY, blockIndex: 2, quote: "Step 2: ship it", body, createdAt: 7 });

beforeEach(() => {
  sent = [];
  failWith = null;
  opened.length = 0;
  document.body.innerHTML = "";
  useInboxStore.setState({ reviewComments: {}, plans: { [PLAN]: { _id: PLAN, doc_id: "jd7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb" } }, sessionDecisions: { sd1: card() } } as any);
  useInboxStore.getState()._setDispatch(async (action: string, args: any[]) => { sent.push({ action, args }); if (failWith && action === "answerPlanReview") throw failWith; return null; }, { owner });
});
afterAll(() => useInboxStore.getState()._clearDispatch(owner));

async function mount(over: Record<string, unknown> = {}, shownHash?: string) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => root.render(<PlanReviewBar review={view(over)} reviewKey={KEY} shownHash={shownHash} />));
  return host;
}
const bar = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-plan-review]")!;
const button = (host: HTMLElement, sel: string) => host.querySelector<HTMLButtonElement>(sel)!;
async function type(el: HTMLTextAreaElement, text: string) {
  const set = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(() => { el.focus(); set.call(el, text); el.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
}
const presses = () => sent.filter((d) => d.action === "answerPlanReview");

test("Request changes needs a note, and the comment on the plan is one", async () => {
  const host = await mount();
  expect(bar(host).dataset.planReview).toBe("waiting");
  expect(button(host, "[data-option='1']").disabled).toBe(true);
  await act(() => button(host, "[data-plan-comment]").click());
  const field = host.querySelector<HTMLTextAreaElement>("[data-plan-overview]")!;
  await type(field, "smaller steps overall");
  await act(() => { field.blur(); });
  expect(useInboxStore.getState().reviewComments[KEY]).toMatchObject([{ id: `overview:${PLAN}:2`, blockIndex: -1, quote: "", body: "smaller steps overall" }]);
  expect(sent.find((d) => d.action === "savePlanNotes")?.args[1][0]).toMatchObject({ client_id: `overview:${PLAN}:2`, block_index: -1, quote: "", body: "smaller steps overall", round: 2 });
  expect(button(host, "[data-option='1']").disabled).toBe(false);
  expect(host.textContent).toContain("1 note");
});

test("emptying the comment takes it out of the batch and the server's record", async () => {
  useInboxStore.setState({ reviewComments: { [KEY]: [{ ...note(`overview:${PLAN}:2`, "x"), blockIndex: -1, quote: "" }] } } as any);
  const host = await mount();
  const field = host.querySelector<HTMLTextAreaElement>("[data-plan-overview]")!;
  expect(field.value).toBe("x");
  await type(field, "  ");
  await act(() => { field.blur(); });
  expect(useInboxStore.getState().reviewComments[KEY]).toBeUndefined();
  expect(sent.find((d) => d.action === "removePlanNotes")?.args[0]).toEqual([`overview:${PLAN}:2`]);
});

test("the press carries the typed text and the window's notes, and names the hash on the page", async () => {
  useInboxStore.setState({ reviewComments: { [KEY]: [note("a", "split this")] } } as any);
  const host = await mount({}, "h2");
  await act(() => button(host, "[data-plan-comment]").click());
  // Typed and pressed at once, before any pause: the press flushes it.
  await type(host.querySelector<HTMLTextAreaElement>("[data-plan-overview]")!, "typed last");
  await act(() => button(host, "[data-option='0']").click());
  expect(presses()).toHaveLength(1);
  const [id, verdict, hash, notes] = presses()[0].args;
  expect([id, verdict, hash]).toEqual(["sd1", "approve", "h2"]);
  expect(notes.map((n: any) => [n.client_id, n.block_index, n.body])).toEqual([["a", 2, "split this"], [`overview:${PLAN}:2`, -1, "typed last"]]);
  expect(notes.every((n: any) => typeof n.updated_at === "number")).toBe(true);
});

test("a press the server refused for good takes the card back and says so", async () => {
  failWith = new Error("Uncaught Error: no");
  const host = await mount({}, "h2");
  await act(async () => { button(host, "[data-option='0']").click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect((useInboxStore.getState().sessionDecisions as any).sd1.status).toBe("pending");
  expect(bar(host).dataset.planReview).toBe("waiting");
  expect(host.textContent).toContain("Didn't go through");
});

test("a card that is not waiting says what happened, in the agent's words when it has them", async () => {
  expect(bar(await mount({ status: "dismissed" })).dataset.planReview).toBe("dismissed");
  expect(document.body.textContent).toContain("You dismissed this review");
  document.body.innerHTML = "";
  const withdrawn = await mount({ status: "withdrawn", withdrawn_reason: "the plan moved to the new spec" });
  expect(bar(withdrawn).dataset.planReview).toBe("withdrawn");
  expect(withdrawn.textContent).toContain("the plan moved to the new spec");
  expect(withdrawn.textContent).not.toContain("Session ended");
  document.body.innerHTML = "";
  const plain = await mount({ status: "withdrawn" });
  expect(plain.textContent).toContain("The agent took this review back");
  document.body.innerHTML = "";
  const ended = await mount({ asker_ended: true });
  expect(bar(ended).dataset.planReview).toBe("gone");
  expect(ended.textContent).toContain("Session ended");
  // Every one lets the person go to the session.
  await act(() => button(ended, "button").click());
  expect(opened).toEqual(["k17x"]);
});

test("a press that could not be sent yet stays painted: the outbox sends it when it can", async () => {
  failWith = new Error("Your request timed out");
  const host = await mount({}, "h2");
  await act(async () => { button(host, "[data-option='0']").click(); });
  // The send retries (1s, 2s, 4s) before it gives the press to the outbox.
  await act(async () => { await new Promise((r) => setTimeout(r, 7500)); });
  expect(presses().length).toBeGreaterThanOrEqual(2);
  expect((useInboxStore.getState().sessionDecisions as any).sd1.status).toBe("answered");
  expect(host.textContent).not.toContain("Didn't go through");
}, 15_000);
