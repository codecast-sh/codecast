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
const { makeDispatchBinding } = await import("../../../lib/dispatchBinding");
const { PlanReviewBar } = await import("../../PlanReviewBar");
const { planReviewOf } = await import("../../../lib/planReview");

const PLAN = "p57aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const KEY = "doc:jd7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const owner = Symbol("plan-review-bar");
let sent: Array<{ action: string; args: any[] }> = [];
let failWith: Error | null = null;
let replyWith: unknown = null;

const card = (over: Record<string, unknown> = {}) => ({ _id: "sd1", status: "pending", conversation_id: "k17x", plan_review: { plan_id: PLAN, round: 2, hash: "h2" }, user_id: "u_me", asked_user_ids: ["u_me"], ...over });
const view = (over: Record<string, unknown> = {}) => planReviewOf([card(over) as any], PLAN)!;
const note = (id: string, body = "") => ({ id, messageId: KEY, blockIndex: 2, quote: "Step 2: ship it", body, createdAt: 7 });

const mounted: Array<ReturnType<typeof createRoot>> = [];
beforeEach(async () => {
  // A bar left mounted by the test before writes its field on unmount: let it, then start clean.
  await act(() => { for (const r of mounted.splice(0)) r.unmount(); });
  sent = [];
  failWith = null;
  replyWith = null;
  opened.length = 0;
  document.body.innerHTML = "";
  useInboxStore.setState({ currentUser: { _id: "u_me" }, reviewComments: {}, plans: { [PLAN]: { _id: PLAN, doc_id: "jd7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb" } }, sessionDecisions: { sd1: card() } } as any);
  useInboxStore.getState()._setDispatch(makeDispatchBinding(async ({ action, args }) => { sent.push({ action, args }); if (failWith && action === "answerPlanReview") throw failWith; return action === "answerPlanReview" ? replyWith : null; }), { owner });
});
afterAll(() => useInboxStore.getState()._clearDispatch(owner));

const roots = new WeakMap<HTMLElement, ReturnType<typeof createRoot>>();
const root = (host: HTMLElement) => roots.get(host)!;
async function mount(over: Record<string, unknown> = {}, shownHash?: string, changes?: any) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.set(host, root);
  mounted.push(root);
  await act(() => root.render(<PlanReviewBar review={view(over)} reviewKey={KEY} shownHash={shownHash} changes={changes} />));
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
  const host = await mount({}, "h2");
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

test("with no hash for the round on the page both answers wait, and a click sends nothing", async () => {
  useInboxStore.setState({ reviewComments: { [KEY]: [note("a", "split this")] } } as any);
  const host = await mount();
  expect(button(host, "[data-option='0']").disabled).toBe(true);
  expect(button(host, "[data-option='1']").disabled).toBe(true);
  expect(host.textContent).toContain("Loading the round");
  await act(() => button(host, "[data-option='0']").click());
  expect(presses()).toHaveLength(0);
  await act(() => root(host).render(<PlanReviewBar review={view()} reviewKey={KEY} shownHash="h2" />));
  expect(button(host, "[data-option='0']").disabled).toBe(false);
  expect(button(host, "[data-option='1']").disabled).toBe(false);
});

test("Request changes counts only the notes the server would take: a picture or a blank note is none", async () => {
  const picture = { ...note("pic", "look"), image: { storageId: "st", point: { x: 1, y: 1 }, width: 2, height: 2 } };
  useInboxStore.setState({ reviewComments: { [KEY]: [picture, { ...note("blank"), quote: "", body: "  " }] } } as any);
  const host = await mount({}, "h2");
  expect(button(host, "[data-option='1']").disabled).toBe(true);
  await act(() => { useInboxStore.getState().addReviewComment(KEY, note("a", "split this")); });
  expect(button(host, "[data-option='1']").disabled).toBe(false);
  expect(host.textContent).toContain("1 note");
});

test("a press the server says carries no note has its own notice, puts the notes back and goes away with the next note", async () => {
  useInboxStore.setState({ reviewComments: { [KEY]: [note("a", "split this")] } } as any);
  replyWith = { refused: "no_notes" };
  const host = await mount({}, "h2");
  await act(async () => { button(host, "[data-option='1']").click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(useInboxStore.getState().reviewComments[KEY]?.map((c) => c.id)).toEqual(["a"]);
  expect(bar(host).dataset.planReview).toBe("waiting");
  expect(host.textContent).not.toContain("Didn't go through");
  expect(host.textContent).not.toContain("The plan changed");
  useInboxStore.getState().removeReviewComment(KEY, "a");
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(host.textContent).toContain("Write a note first");
  await act(() => { useInboxStore.getState().addReviewComment(KEY, note("b", "again")); });
  expect(host.textContent).not.toContain("Write a note first");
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
  // A session a person only closed is alive (the queue says asker_ended, the server's own rule says asker_gone: false): the buttons stay.
  const closed = await mount({ asker_ended: true, asker_gone: false }, "h2");
  expect(bar(closed).dataset.planReview).toBe("waiting");
  expect(closed.textContent).not.toContain("Session ended");
  expect(button(closed, "[data-option='0']").disabled).toBe(false);
  document.body.innerHTML = "";
  const ended = await mount({ asker_ended: true, asker_gone: true });
  expect(bar(ended).dataset.planReview).toBe("gone");
  expect(ended.textContent).toContain("Session ended");
  // Every one lets the person go to the session.
  await act(() => button(ended, "button").click());
  expect(opened).toEqual(["k17x"]);
});

test("an answer given in an agent's tab says so, as the decision's page does, and one given in a person's tab says nothing of it", async () => {
  for (const [answer_index, state] of [[0, "approved"], [1, "changes"]] as const) {
    document.body.innerHTML = "";
    const tab = await mount({ status: "answered", answer_index, answered_by: { kind: "user", id: "u_me", agent_tab: true } });
    expect(bar(tab).dataset.planReview).toBe(state);
    expect(tab.textContent).toContain("in an agent's tab");
    document.body.innerHTML = "";
    const own = await mount({ status: "answered", answer_index, answered_by: { kind: "user", id: "u_me" } });
    expect(bar(own).dataset.planReview).toBe(state);
    expect(own.textContent).not.toContain("agent's tab");
  }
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

test("a comment on the whole plan from an earlier round is shown with its round, counts, and goes with the press as that round's", async () => {
  const earlier = { id: `overview:${PLAN}:1`, messageId: KEY, blockIndex: -1, quote: "", body: "smaller steps overall", createdAt: 5, updatedAt: 5, round: 1 };
  useInboxStore.setState({ reviewComments: { [KEY]: [earlier] } } as any);
  const host = await mount({}, "h2");
  const shown = host.querySelector("[data-plan-earlier-comments]")!;
  expect(shown.textContent).toContain("Round 1");
  expect(shown.textContent).toContain("smaller steps overall");
  expect(host.textContent).toContain("1 note");
  expect(button(host, "[data-option='1']").disabled).toBe(false);
  await act(async () => { button(host, "[data-option='1']").click(); });
  expect(presses()[0].args[3].map((n: any) => [n.client_id, n.round, n.block_index, n.quote])).toEqual([[`overview:${PLAN}:1`, 1, -1, ""]]);
});

test("a comment of an earlier round can be taken back from the bar", async () => {
  useInboxStore.setState({ reviewComments: { [KEY]: [{ id: `overview:${PLAN}:1`, messageId: KEY, blockIndex: -1, quote: "", body: "gone soon", createdAt: 5, round: 1 }] } } as any);
  const host = await mount({}, "h2");
  await act(() => host.querySelector<HTMLButtonElement>("[data-plan-earlier-comments] button")!.click());
  expect(useInboxStore.getState().reviewComments[KEY]).toBeUndefined();
  expect(host.querySelector("[data-plan-earlier-comments]")).toBeNull();
});

test("a press the server refused for want of room says how many notes were not saved and what to do, and keeps the notes", async () => {
  useInboxStore.setState({ reviewComments: { [KEY]: [note("a", "split this")] } } as any);
  replyWith = { refused: "too_many", over: 3, error: "words" };
  const host = await mount({}, "h2");
  await act(async () => { button(host, "[data-option='1']").click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(host.textContent).toContain("3 notes were not saved: a plan keeps at most 500 unsent notes of one person. Delete 3 notes, then try again");
  expect(host.textContent).not.toContain("Didn't go through");
  expect(useInboxStore.getState().reviewComments[KEY]?.map((c) => c.id)).toEqual(["a"]);
  expect((useInboxStore.getState().sessionDecisions as any).sd1.status).toBe("pending");
});

test("a press the server could not take notes of says so, and keeps them", async () => {
  useInboxStore.setState({ reviewComments: { [KEY]: [note("a", "split this")] } } as any);
  replyWith = { refused: "not_taken", count: 1, error: "words" };
  const host = await mount({}, "h2");
  await act(async () => { button(host, "[data-option='0']").click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  expect(host.textContent).toContain("1 note could not be saved. Reload the page, then try again");
  expect(useInboxStore.getState().reviewComments[KEY]?.map((c) => c.id)).toEqual(["a"]);
});

test("while the server holds all the notes it keeps for the person, a note it does not hold is said so before any press", async () => {
  const held = Array.from({ length: 500 }, (_, i) => ({ ...note(`h${i}`, "kept"), serverNote: true }));
  useInboxStore.setState({ reviewComments: { [KEY]: [...held, note("extra", "one more")] } } as any);
  const host = await mount({}, "h2");
  expect(host.textContent).toContain("1 note was not saved: a plan keeps at most 500 unsent notes of one person. Delete a note, then try again");
  await act(() => { useInboxStore.getState().removeReviewComment(KEY, "h0"); useInboxStore.getState().removeReviewComment(KEY, "extra"); });
  expect(host.textContent).not.toContain("not saved");
});

const changesOf = (over: Record<string, unknown> = {}) => {
  const log: Array<[string, unknown?]> = [];
  const value = { earlier: [1], against: 1, open: false, state: "ready", counts: { added: 2, changed: 1, removed: 0 }, view: null, toggle: () => log.push(["toggle"]), pick: (r: number) => log.push(["pick", r]), ...over };
  return { value, log };
};

test("a plan with an earlier round offers Changes beside the round, and one press switches", async () => {
  const { value, log } = changesOf();
  const host = await mount({}, "h2", value);
  const toggle = button(host, "[data-plan-changes-toggle]");
  expect(toggle.getAttribute("aria-pressed")).toBe("false");
  expect(toggle.textContent).toContain("+2");
  expect(toggle.textContent).toContain("~1");
  expect(toggle.textContent).not.toContain("-0");
  expect(host.querySelector("[data-plan-changes-round]")).toBeNull();
  await act(() => toggle.click());
  expect(log).toEqual([["toggle"]]);
});

test("with no earlier round the bar has no Changes", async () => {
  const host = await mount({}, "h2", null);
  expect(host.querySelector("[data-plan-changes-state]")).toBeNull();
});

test("more than one earlier round adds a menu that picks the round", async () => {
  const { value, log } = changesOf({ earlier: [2, 1], against: 2, open: true });
  const host = await mount({}, "h2", value);
  expect(button(host, "[data-plan-changes-toggle]").getAttribute("aria-pressed")).toBe("true");
  const menu = host.querySelector<HTMLSelectElement>("[data-plan-changes-round]")!;
  expect([...menu.options].map((o) => o.value)).toEqual(["2", "1"]);
  await act(() => { menu.value = "1"; menu.dispatchEvent(new dom.window.Event("change", { bubbles: true })); });
  expect(log).toEqual([["pick", 1]]);
});

test("a round that is loading, unreadable or the same text is a label, never a button", async () => {
  for (const [state, text] of [["loading", "Changes"], ["unreadable", "Round 1 unavailable"], ["same", "No changes"]] as const) {
    document.body.innerHTML = "";
    const { value } = changesOf({ state, counts: undefined });
    const host = await mount({}, "h2", value);
    expect(host.querySelector(`[data-plan-changes-state='${state}']`)?.textContent).toBe(text);
    expect(host.querySelector("[data-plan-changes-toggle]")).toBeNull();
  }
});

test("the toggle shows in the approved and changes-sent looks too, and the press still names the current round's hash", async () => {
  const { value } = changesOf();
  for (const over of [{ status: "answered", answer: "approve" }, { status: "answered", answer: "changes" }] as Array<Record<string, unknown>>) {
    document.body.innerHTML = "";
    const host = await mount(over, "h2", value);
    expect(host.querySelector("[data-plan-changes-toggle]"), JSON.stringify(over)).not.toBeNull();
  }
  useInboxStore.setState({ reviewComments: { [KEY]: [note("a", "split this")] } } as any);
  document.body.innerHTML = "";
  const open = changesOf({ open: true });
  const host = await mount({}, "h2", open.value);
  await act(async () => { button(host, "[data-option='1']").click(); });
  expect(presses()[0].args.join(",")).toContain("h2");
});

test("a person the card does not ask sees the round and who it is asked of, and no button that answers", async () => {
  const host = await mount({ asked_user_ids: ["u_bea"], user_id: "u_bea" }, "h2");
  expect(bar(host).dataset.planReview).toBe("not-asked");
  expect(host.querySelector("[data-option]")).toBeNull();
  expect(host.textContent).toContain("Round 2");
  expect(host.textContent).toContain("Asked of someone else");
  expect(presses()).toEqual([]);
});

test("the people the card asks and its owner without a list both get the buttons", async () => {
  expect(bar(await mount({ asked_user_ids: ["u_bea", "u_me"] }, "h2")).dataset.planReview).toBe("waiting");
  expect(bar(await mount({ asked_user_ids: undefined, user_id: "u_me" }, "h2")).dataset.planReview).toBe("waiting");
});

test("a note past what the server holds waits both buttons and names itself, before any press", async () => {
  useInboxStore.setState({ reviewComments: { [KEY]: [note("a", "x".repeat(20_001)), note("b", "fine")] } } as any);
  const host = await mount({}, "h2");
  expect(host.querySelector("[data-plan-too-long]")?.textContent).toMatch(/1 note is too long: a note and its quote hold at most 20,000 characters each/);
  expect(button(host, "[data-option='1']").disabled).toBe(true);
  expect(button(host, "[data-option='0']").disabled).toBe(true);
  await act(() => button(host, "[data-option='0']").click());
  expect(presses()).toEqual([]);
  // A quoted passage past its own limit is as long.
  useInboxStore.setState({ reviewComments: { [KEY]: [{ ...note("q", "words"), quote: "q".repeat(20_001) }] } } as any);
  const quoted = await mount({}, "h2");
  expect(quoted.querySelector("[data-plan-too-long]")).not.toBeNull();
});

test("the comment on the plan counts its characters near the limit, in red past it", async () => {
  useInboxStore.setState({ reviewComments: { [KEY]: [{ ...note(`overview:${PLAN}:2`, "x".repeat(19_000)), blockIndex: -1, quote: "" }] } } as any);
  const host = await mount({}, "h2");
  expect(host.querySelector("[data-plan-overview-count]")?.textContent).toBe("19,000 / 20,000");
  expect(host.querySelector("[data-plan-overview-count]")!.className).not.toContain("text-sol-red");
  await type(host.querySelector<HTMLTextAreaElement>("[data-plan-overview]")!, "x".repeat(20_001));
  expect(host.querySelector("[data-plan-overview-count]")!.className).toContain("text-sol-red");
  // Far from the limit the box shows no count.
  await type(host.querySelector<HTMLTextAreaElement>("[data-plan-overview]")!, "short");
  expect(host.querySelector("[data-plan-overview-count]")).toBeNull();
});
