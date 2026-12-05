import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// A reader cannot decide from a question and its option labels; the context
// the asker wrote is what the answer rests on. The sheet reads it whole, in
// one flow with the options after it; the fold shows the question and its
// status only, and opening it is the sheet.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ usePendingPermissions: () => undefined }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
mock.module("../../PublishedPageEmbed", () => ({ PublishedPageEmbed: () => null }));
// Wraps the real renderer rather than replacing it: bun shares this mock with every later file in a run, and those read real markdown.
const RealMarkdown = (await import("../../tools/MarkdownRenderer")).MarkdownRenderer;
mock.module("../../tools/MarkdownRenderer", () => ({ MarkdownRenderer: (props: any) => <div data-md><RealMarkdown {...props} /></div> }));

import { SessionDecisionCard, forgetFoldedAsks } from "../../SessionDecisionCard";

// A fold outlives its card (ct-106035), and these tests fold the same keys.
beforeEach(() => forgetFoldedAsks());

import { closeDomWindow } from "../../../test-helpers/domGlobals";
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/questions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const context = "The migration is deployed and idempotent.\n\nRunning it now seats four workspaces and bills one turn each.";
const item = (blocking: boolean): any => ({
  key: "decide:d1",
  source: "decide",
  conversationId: "c1",
  decisionId: "d1",
  question: "Run the one time root seat on prod now, or wait?",
  contextMd: context,
  options: [
    { label: "Run it now", description: "seats 4 workspaces" },
    { label: "Wait", description: "nothing runs" },
  ],
  blocking,
  defaultOption: blocking ? undefined : 1,
  createdAt: Date.now() - 60_000,
});

async function mount(ui: React.ReactNode) {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter>{ui}</MemoryRouter>));
  return { pane, unmount: () => act(() => root.unmount()) };
}

function readingOrder(pane: HTMLElement) {
  const question = pane.querySelector("h1.decision-question")!;
  const body = pane.querySelector("[data-decision-context]")!;
  const firstOption = pane.querySelector("[data-option]")!;
  expect(question).not.toBeNull();
  expect(body).not.toBeNull();
  expect(firstOption).not.toBeNull();
  // The reasoning sits between the question and the option rows, all in one flow.
  expect(question.compareDocumentPosition(body) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(body.compareDocumentPosition(firstOption) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  return body;
}

test("an advisory card in a session view starts folded to one badge: the question on its tooltip, no reasoning, one click to open", async () => {
  const { pane, unmount } = await mount(<SessionDecisionCard item={item(false)} stepper={null} />);
  const fold = pane.firstElementChild!;
  expect(fold.classList.contains("decision-card")).toBe(true);
  expect(fold.classList.contains("decision-fold")).toBe(true);
  const pill = fold.querySelector("button") as HTMLButtonElement;
  expect(fold.querySelectorAll("button")).toHaveLength(1);
  expect(pill.textContent).toContain("Asked for your steer");
  expect(pill.title).toContain("root seat");
  expect(pill.title).toContain("proceeding with Wait");
  expect(fold.textContent).not.toContain("root seat");
  expect(pane.querySelector("[data-decision-context]")).toBeNull();
  expect(pane.querySelector("[data-option]")).toBeNull();
  await act(() => { pill.click(); });
  expect(pane.firstElementChild!.classList.contains("decision-doc")).toBe(true);
  const body = readingOrder(pane);
  expect(body.textContent).toContain("seats four workspaces and bills one turn each");
  unmount();
});

test("a blocking card owns the pane and reads the reasoning whole, in the document page's type", async () => {
  const { pane, unmount } = await mount(<SessionDecisionCard item={item(true)} stepper={null} />);
  const root = pane.firstElementChild!;
  expect(root.classList.contains("decision-doc")).toBe(true);
  expect(root.classList.contains("decision-sheet")).toBe(true);
  const body = readingOrder(pane);
  expect(body.textContent).toContain("bills one turn each");
  expect(pane.querySelector("h1.decision-question")!.textContent).toContain("root seat");
  // Nothing in the sheet scrolls on its own: one scroll box holds the
  // question, the reasoning and the options together.
  const scrollers = Array.from(pane.querySelectorAll<HTMLElement>("[class*='overflow-y-auto']"));
  expect(scrollers).toHaveLength(1);
  expect(scrollers[0].contains(pane.querySelector("h1.decision-question"))).toBe(true);
  expect(scrollers[0].contains(pane.querySelector("[data-option]"))).toBe(true);
  unmount();
});

test("in the queue an advisory card opens as the sheet, with its place in the queue on the chrome row", async () => {
  const stepper: any = { position: 2, total: 5, onDone: () => {}, onSkip: () => {}, onExit: () => {} };
  const { pane, unmount } = await mount(<SessionDecisionCard item={item(false)} stepper={stepper} />);
  const root = pane.firstElementChild!;
  expect(root.classList.contains("decision-sheet")).toBe(true);
  const place = pane.querySelector("[data-decision-place]")!;
  expect(place.textContent).toContain("2 of 5");
  expect(place.querySelector('[aria-label="Previous decision"]')).toBeNull(); // no onPrev handed in
  expect(place.querySelector('[aria-label="Next decision"]')).not.toBeNull();
  readingOrder(pane);
  unmount();
});

test("the sheet seats the reasoning, the options and the thread as cells of one grid, so a wide pane can set the options beside the other two", async () => {
  const { pane, unmount } = await mount(<SessionDecisionCard item={item(true)} stepper={null} />);
  const grid = pane.querySelector(".decision-sheet-grid")!;
  expect(grid.getAttribute("data-split")).toBe("true");
  expect(grid.children).toHaveLength(3);
  expect(grid.children[0].classList.contains("decision-sheet-context")).toBe(true);
  expect(grid.children[1].classList.contains("decision-sheet-options")).toBe(true);
  // The thread's cell: empty, so drawn as nothing, until someone writes in the thread.
  expect(grid.children[2].classList.contains("decision-sheet-thread")).toBe(true);
  expect(grid.children[2].childElementCount).toBe(0);
  unmount();
});

test("a question with no reasoning keeps one column", async () => {
  const bare = { ...item(true), contextMd: undefined };
  const { pane, unmount } = await mount(<SessionDecisionCard item={bare} stepper={null} />);
  const grid = pane.querySelector(".decision-sheet-grid")!;
  expect(grid.getAttribute("data-split")).toBe("false");
  // The options, and the thread's cell after them, which draws nothing while empty.
  expect([...grid.children].map((c) => c.className.split(" ")[0])).toEqual(["decision-sheet-options", "decision-sheet-thread"]);
  expect(grid.children[1].childElementCount).toBe(0);
  unmount();
});

// A decision posted from a role's own standing thread is the role's ask
// (org-staffing.md S28): the chrome row reads as that role, its face and
// handle, in the sheet and on the fold, never "Waiting on your decision".
test("a decision from a role's standing thread names the role that asks", async () => {
  const role = { _id: "org_roles_growth", short_id: "or-7", name: "Growth lead", handle: "growth", avatar: "stag", status: "active", tenure_kind: "standing" };
  const session = { _id: "c1", title: "Growth lead", standing_role_id: "org_roles_growth", role, project_path: "/src/union" };
  const sheet = await mount(<SessionDecisionCard item={{ ...item(true), session }} stepper={null} />);
  const asker = sheet.pane.querySelector("[data-decision-asker]")!;
  expect(asker.getAttribute("data-decision-asker")).toBe("growth");
  expect(asker.textContent).toContain("@growth asks");
  expect(sheet.pane.textContent).not.toContain("Waiting on your decision");
  sheet.unmount();
  const fold = await mount(<SessionDecisionCard item={{ ...item(false), session }} stepper={null} />);
  expect(fold.pane.textContent).toContain("@growth asks");
  expect(fold.pane.textContent).not.toContain("Asked for your steer");
  fold.unmount();
});

// One decision, one place to read it: a plan gate attaches the plan as a
// document, and the sheet draws it with the facts and the ladder the decision
// page draws (DecisionSections), never a link out to read what is answered.
test("the sheet reads an attached document and the task in place, with no link to the page, and no ladder when no role stood between", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  const decision: any = {
    _id: "d2", short_id: "sd-9", conversation_id: "c1", status: "pending", blocking: true, created_at: Date.now() - 60_000,
    question: "Approve the plan?", options: [{ label: "Approve" }, { label: "Revise" }], task_id: "t1", station: "plan_gate",
  };
  useInboxStore.getState().syncTable("decisionDetails", [{
    _id: "d2", decision,
    doc: { _id: "doc1", content: "## The plan\n\nStale callbacks get a promise flag." },
    task: { _id: "t1", short_id: "ct-42", title: "Call cards ring the wrong numbers" },
    stack: null, ladder: [], asked_users: [{ _id: "u1", name: "Ashot" }], holder_role: null, grant_offer: null, grant: null,
  } as any]);
  const plan = { ...item(true), key: "decide:d2", decisionId: "d2", docId: "doc1", contextMd: undefined, question: decision.question, options: decision.options };
  const { pane, unmount } = await mount(<SessionDecisionCard item={plan} stepper={null} />);
  expect(pane.querySelector("[data-decision-doc]")!.textContent).toContain("Stale callbacks get a promise flag");
  expect(pane.textContent).toContain("ct-42");
  expect(pane.textContent).not.toContain("The ladder");
  expect(pane.textContent).not.toContain("read the full decision");
  expect(pane.querySelector("a[href^='/decisions/']")).toBeNull();
  unmount();
});

test("a blocking card stays folded when the pane was just opened at a message: the jump asked for the thread", async () => {
  const { pane, unmount } = await mount(<SessionDecisionCard item={item(true)} stepper={null} targetNonce={Date.now()} />);
  expect(pane.firstElementChild!.classList.contains("decision-fold")).toBe(true);
  unmount();
  // A target from long before the ask says nothing about it.
  const stale = await mount(<SessionDecisionCard item={item(true)} stepper={null} targetNonce={Date.now() - 60_000} />);
  expect(stale.pane.firstElementChild!.classList.contains("decision-sheet")).toBe(true);
  stale.unmount();
});

test("scrolling up off the top of the sheet folds it and puts the thread on the ask", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  const before = useInboxStore.getState().messages;
  useInboxStore.setState({ messages: { ...before, c1: [
    { _id: "m1", role: "user", content: "seat the roots" },
    { _id: "m2", role: "assistant", content: "", tool_calls: [{ id: "t1", name: "Bash", input: "cast decide \"Run the one time root seat on prod now, or wait?\"" }] },
    { _id: "m3", role: "assistant", content: "waiting" },
  ] } } as any);
  const scrolled: string[] = [];
  const { pane, unmount } = await mount(<SessionDecisionCard item={item(true)} stepper={null} scrollToMessage={(id) => scrolled.push(id)} />);
  const sheet = pane.firstElementChild!;
  await act(() => { sheet.dispatchEvent(new dom.window.WheelEvent("wheel", { deltaY: -40, bubbles: true })); });
  expect(pane.firstElementChild!.classList.contains("decision-fold")).toBe(true);
  expect(scrolled).toEqual(["m2"]);
  unmount();
  useInboxStore.setState({ messages: before } as any);
});

test("a thread with several open asks steps between them from the sheet's header, without answering", async () => {
  const second = { ...item(true), key: "decide:d2", decisionId: "d2", question: "Who may use the credential?" };
  const picked: Array<[string, string]> = [];
  const { pane, unmount } = await mount(<SessionDecisionCard item={item(true)} stepper={null} asks={[item(true), second]} onPick={(key, size) => picked.push([key, size])} />);
  const place = pane.querySelector("[data-decision-place]")!;
  expect(place.textContent).toContain("1 of 2");
  await act(() => { (place.querySelector('[aria-label="Next decision in this thread"]') as HTMLElement).click(); });
  await act(() => { (place.querySelector('[aria-label="Previous decision in this thread"]') as HTMLElement).click(); });
  // Either way from the first of two lands on the second, at the size being read.
  expect(picked).toEqual([["decide:d2", "full"], ["decide:d2", "full"]]);
  unmount();
});

test("an ask picked from the card opens at the size it was picked at, whatever it would open at by itself", async () => {
  const { pane, unmount } = await mount(<SessionDecisionCard item={item(true)} stepper={null} startSize="line" />);
  expect(pane.firstElementChild!.classList.contains("decision-fold")).toBe(true);
  unmount();
});

// The thread's card as the conversation view mounts it: one pane that outlives the thread it shows.
const { ThemeContext } = await import("../../ThemeProvider");
const { ThreadDecisionCard } = await import("../../SessionDecisionCard");
const Thread = ({ conversationId, asks }: { conversationId: string; asks: any[] }) => <ThreadDecisionCard conversationId={conversationId} asks={asks} stepper={null} />;
const modern = (ui: React.ReactNode) => (
  <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any}>{ui}</ThemeContext.Provider>
);
const ask = (n: number, blocking = false): any => ({ ...item(blocking), key: `decide:d${n}`, decisionId: `d${n}`, question: `Question ${n}?` });
const press = (el: Element | null) => act(() => { (el as HTMLElement).click(); });

test("in the Modern style a thread's other asks are rows on the docked card: pressing one brings it up, and once it is answered the card is back on the first", async () => {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  const draw = (asks: any[]) => act(() => root.render(<MemoryRouter>{modern(<Thread conversationId="c1" asks={asks} />)}</MemoryRouter>));
  const question = () => pane.querySelector("[data-cc-ask-question]")?.textContent;
  const rows = () => [...pane.querySelectorAll("[data-decision-other]")].map((b) => b.getAttribute("data-decision-other"));

  await draw([ask(1), ask(2), ask(3)]);
  expect(question()).toBe("Question 1?");
  expect(rows()).toEqual(["decide:d2", "decide:d3"]);
  // The agent's default on each of these is the second option.
  expect(pane.querySelector("[data-decision-options] [data-decision-proceeding]")?.textContent).toBe("proceeding with this");

  await press(pane.querySelector('[data-decision-other="decide:d3"]'));
  expect(question()).toBe("Question 3?");
  expect(rows()).toEqual(["decide:d1", "decide:d2"]);
  // Picked from the dock, it stays docked.
  expect(pane.querySelector("[data-session-decision]")!.classList.contains("decision-fold")).toBe(true);

  // Answered: it leaves the thread's asks and the first is shown again.
  await draw([ask(1), ask(2)]);
  expect(question()).toBe("Question 1?");
  expect(rows()).toEqual(["decide:d2"]);
  await act(() => root.unmount());
});

test("what is typed as an answer is still there after stepping to another ask and back", async () => {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter>{modern(<Thread conversationId="c1" asks={[ask(1), ask(2)]} />)}</MemoryRouter>));
  const box = () => pane.querySelector<HTMLInputElement>('input[data-decision-words]')!;
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(() => { setValue.call(box(), "neither, pause it at night"); box().dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
  expect(box().value).toBe("neither, pause it at night");
  await press(pane.querySelector('[data-decision-other="decide:d2"]'));
  expect(box().value).toBe("");
  await press(pane.querySelector('[data-decision-other="decide:d1"]'));
  expect(box().value).toBe("neither, pause it at night");
  await act(() => root.unmount());
  const { useInboxStore } = await import("../../../store/inboxStore");
  useInboxStore.getState().clearDraft("decision:d1");
});

test("an advisory ask stepped to in the sheet, then folded, stays folded when the person leaves the thread and comes back", async () => {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  const draw = (conversationId: string, asks: any[]) => act(() => root.render(<MemoryRouter><Thread conversationId={conversationId} asks={asks} /></MemoryRouter>));
  const card = () => pane.querySelector("[data-session-decision]");
  const asks = [ask(1, true), ask(2)];

  await draw("c1", asks);
  // The blocking ask opens as the sheet; stepping from its header brings the advisory one up as the sheet too.
  expect(card()!.classList.contains("decision-sheet")).toBe(true);
  await press(pane.querySelector('[aria-label="Next decision in this thread"]'));
  expect(pane.querySelector("h1.decision-question")!.textContent).toBe("Question 2?");
  expect(card()!.classList.contains("decision-sheet")).toBe(true);

  // Another thread, then back: the pick was this visit's, so the thread opens on its first ask, as it always has.
  await draw("c2", []);
  expect(card()).toBeNull();
  await draw("c1", asks);
  expect(pane.querySelector("h1.decision-question")!.textContent).toBe("Question 1?");

  // And the size is spent once: the same ask drawn again (its card remounted) opens the way it opens by itself.
  await press(pane.querySelector('[aria-label="Next decision in this thread"]'));
  expect(card()!.classList.contains("decision-sheet")).toBe(true);
  await draw("c1", []);
  await draw("c1", [ask(2)]);
  expect(card()!.classList.contains("decision-fold")).toBe(true);
  await act(() => root.unmount());
});

test("stepping the queue through one thread's asks moves the card to the queue's current ask", async () => {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  const asks = [ask(1), ask(2), ask(3)];
  const draw = (n: number) => act(() => root.render(<MemoryRouter><ThreadDecisionCard conversationId="c1" asks={asks}
    fallback={asks[n - 1]} stepper={{ item: asks[n - 1], position: n, total: 3, onDone: () => {}, onSkip: () => {}, onExit: () => {} } as any} /></MemoryRouter>));
  const question = () => pane.querySelector("h1.decision-question")!.textContent;
  await draw(2);
  expect(question()).toBe("Question 2?");
  await draw(3);
  expect(question()).toBe("Question 3?");
  await draw(1);
  expect(question()).toBe("Question 1?");
  await act(() => root.unmount());
});

test("a permission ask behind an ordinary one is never a row or a step: it waits for its own card in the transcript", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  const before = useInboxStore.getState().sessionDecisions;
  useInboxStore.setState({ sessionDecisions: { ...before, d2: { _id: "d2", conversation_id: "c1", status: "pending", question: "Question 2?", options: [], run: { id: "r1" } } } } as any);
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter>{modern(<Thread conversationId="c1" asks={[ask(1), ask(2), ask(3)]} />)}</MemoryRouter>));
  expect(pane.querySelector("[data-cc-ask-question]")!.textContent).toBe("Question 1?");
  expect([...pane.querySelectorAll("[data-decision-other]")].map((b) => b.getAttribute("data-decision-other"))).toEqual(["decide:d3"]);
  // Counted among the asks the card steps through: two, not three.
  expect(pane.querySelector("[data-cc-ask]")!.textContent).toContain("1 of 2");
  await act(() => root.unmount());
  useInboxStore.setState({ sessionDecisions: before } as any);
});

test("the rows opened past the first few stay open from one ask to the next", async () => {
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter>{modern(<Thread conversationId="c1" asks={[1, 2, 3, 4, 5, 6].map((n) => ask(n))} />)}</MemoryRouter>));
  const rows = () => pane.querySelectorAll("[data-decision-other]").length;
  expect(rows()).toBe(3);
  await press(pane.querySelector("[data-decision-others-more]"));
  expect(rows()).toBe(5);
  await press(pane.querySelector('[data-decision-other="decide:d6"]'));
  expect(pane.querySelector("[data-cc-ask-question]")!.textContent).toBe("Question 6?");
  expect(rows()).toBe(5);
  await act(() => root.unmount());
});

// A run's gate takes only its options: typed words reach the run as a
// question back, so answering with them closed the card and the words were
// seen nowhere. On a gate they go to the asking session in the card's thread:
// the card stays, the words stay on it, and no answer is recorded.
test("on a run gate, words typed in the own-words box go to the thread and the card stays", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  useInboxStore.getState().syncTable("sessionDecisions", [{
    _id: "d5", short_id: "sd-5", conversation_id: "c1", status: "pending", blocking: true, created_at: Date.now() - 60_000,
    question: "Ship it?", options: [{ label: "Ship" }, { label: "Wait" }], workflow_run_id: "run1",
  } as any]);
  const calls: string[] = [];
  const real = useInboxStore.getState();
  useInboxStore.setState({
    commentOnDecision: (async (_id: string, text: string) => { calls.push(`comment:${text}`); }) as any,
    askDecisionSession: (async () => { calls.push("ask"); }) as any,
    answerDecision: (async () => { calls.push("answer"); }) as any,
  });
  const gate = { ...item(true), key: "decide:d5", decisionId: "d5", question: "Ship it?" };
  const done: string[] = [];
  const stepper: any = { position: 1, total: 1, onDone: () => done.push("done"), onSkip: () => {}, onPrev: () => {} };
  const { pane, unmount } = await mount(<SessionDecisionCard item={gate} stepper={stepper} />);
  expect(pane.querySelector("textarea")).toBeNull();
  const discuss = pane.querySelector<HTMLButtonElement>("[data-decision-ask]")!;
  expect(discuss.textContent).toContain("Discuss with");
  await act(() => { discuss.click(); });
  const box = pane.querySelector("textarea")!;
  expect(box.getAttribute("placeholder")).toContain("session that asked");
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(() => { setValue.call(box, "why not follow the main address only?"); box.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
  await act(async () => { box.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await new Promise((r) => setTimeout(r, 0)); });
  expect(calls).toEqual(["comment:why not follow the main address only?", "ask"]);
  expect(done).toEqual([]);
  expect(pane.querySelector("[data-session-decision]")).not.toBeNull();
  useInboxStore.setState({ commentOnDecision: real.commentOnDecision, askDecisionSession: real.askDecisionSession, answerDecision: real.answerDecision });
  useInboxStore.getState().clearDraft("decision:d5");
  unmount();
});

// Off a run, typed words are as often a question about the options as an
// answer. Return asks the session in the card's thread and the card stays;
// ⌘Return settles the question with the words, as Return once did.
test("on an ordinary decision, Return asks and keeps the card; ⌘Return answers with the words", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  useInboxStore.getState().syncTable("sessionDecisions", [{
    _id: "d6", short_id: "sd-6", conversation_id: "c1", status: "pending", blocking: true, created_at: Date.now() - 60_000,
    question: "Which shim?", options: [{ label: "Swift" }, { label: "Fork" }],
  } as any]);
  const calls: string[] = [];
  const real = useInboxStore.getState();
  useInboxStore.setState({
    commentOnDecision: (async (_id: string, text: string) => { calls.push(`comment:${text}`); }) as any,
    askDecisionSession: (async () => { calls.push("ask"); }) as any,
    answerDecision: (async (_id: string, input: any) => { calls.push(`answer:${input.text}`); }) as any,
  });
  const card = { ...item(true), key: "decide:d6", decisionId: "d6", question: "Which shim?" };
  const done: string[] = [];
  const stepper: any = { position: 1, total: 1, onDone: () => done.push("done"), onSkip: () => {}, onPrev: () => {} };
  const { pane, unmount } = await mount(<SessionDecisionCard item={card} stepper={stepper} />);
  const typeAndPress = async (text: string, mods: KeyboardEventInit = {}) => {
    if (!pane.querySelector("textarea")) {
      await act(() => { pane.querySelector<HTMLElement>("[data-session-decision]")!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "t", bubbles: true })); });
    }
    const box = pane.querySelector("textarea")!;
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(() => { setValue.call(box, text); box.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
    await act(async () => { box.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, ...mods })); await new Promise((r) => setTimeout(r, 0)); });
  };
  await typeAndPress("tradeoffs between 1 and 3?");
  expect(calls).toEqual(["comment:tradeoffs between 1 and 3?", "ask"]);
  expect(done).toEqual([]);
  await typeAndPress("go with Swift, revisit after the spike", { metaKey: true });
  expect(calls.at(-1)).toBe("answer:go with Swift, revisit after the spike");
  expect(done).toEqual(["done"]);
  useInboxStore.setState({ commentOnDecision: real.commentOnDecision, askDecisionSession: real.askDecisionSession, answerDecision: real.answerDecision });
  useInboxStore.getState().clearDraft("decision:d6");
  unmount();
});

// The docked card asks the same way: Return asks and the card stays, with the
// box saying so; ⌘Return answers with the words.
test("on the docked card, Return asks and the card stays; ⌘Return answers with the words", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  const calls: string[] = [];
  const real = useInboxStore.getState();
  useInboxStore.setState({
    commentOnDecision: (async (_id: string, text: string) => { calls.push(`comment:${text}`); }) as any,
    askDecisionSession: (async () => { calls.push("ask"); }) as any,
    answerDecision: (async (_id: string, input: any) => { calls.push(`answer:${input.text}`); }) as any,
  });
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  // Its own conversation: the test before answered c1's card from the sheet, which opens c1's next ask as the sheet.
  await act(() => root.render(<MemoryRouter>{modern(<Thread conversationId="c7" asks={[{ ...ask(7), conversationId: "c7" }]} />)}</MemoryRouter>));
  const box = () => pane.querySelector<HTMLInputElement>("input[data-decision-words]")!;
  expect(box().getAttribute("data-decision-words")).toBe("ask-or-answer");
  expect(box().placeholder).toBe("Ask the session, or answer in your own words");
  const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  const type = (text: string) => act(() => { setValue.call(box(), text); box().dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
  await type("what does option 2 cost?");
  expect(pane.querySelector("[data-decision-words-keys]")?.textContent).toContain("answer with this");
  await act(async () => { box().form!.requestSubmit(); await new Promise((r) => setTimeout(r, 0)); });
  expect(calls).toEqual(["comment:what does option 2 cost?", "ask"]);
  expect(pane.querySelector("[data-cc-ask-question]")?.textContent).toBe("Question 7?");
  await type("go with 1");
  await act(async () => { box().dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", metaKey: true, bubbles: true })); await new Promise((r) => setTimeout(r, 0)); });
  expect(calls.at(-1)).toBe("answer:go with 1");
  useInboxStore.setState({ commentOnDecision: real.commentOnDecision, askDecisionSession: real.askDecisionSession, answerDecision: real.answerDecision });
  useInboxStore.getState().clearDraft("decision:d7");
  await act(() => root.unmount());
});

// The docked card shares the pane with the transcript, so its thread is one
// row there, never the comments themselves: drawn whole, a long reply stood
// the card taller than the window. The row opens the sheet, which has it all.
test("the docked card draws its thread as one row; pressing it opens the sheet at the thread and reads it", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  const before = useInboxStore.getState().decisionComments;
  const realMark = useInboxStore.getState().markThreadRead;
  const read: any[][] = [];
  const reply = `The failed review is run 47080523142.\n\n${"- one more line of a long reply\n".repeat(80)}`;
  useInboxStore.setState({ decisionComments: {
    q1: { _id: "q1", decision_id: "d8", content: "where can I see this review?", created_at: Date.now() - 120_000, author_kind: "user", author_user_id: "u2", author_name: "Amey" },
    q2: { _id: "q2", decision_id: "d8", content: reply, created_at: Date.now() - 60_000, author_kind: "agent", agent_status: "done", author_name: "Slackbot work", decision_session_id: "c8" },
  }, markThreadRead: ((...args: any[]) => { read.push(args); }) as any } as any);
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(<MemoryRouter>{modern(<Thread conversationId="c8" asks={[{ ...ask(8), conversationId: "c8" }]} />)}</MemoryRouter>));
  const card = () => pane.querySelector<HTMLElement>("[data-session-decision]")!;
  expect(card().classList.contains("decision-fold")).toBe(true);
  // One scroller in the view, the transcript's: the dock grows to what it holds and never scrolls inside itself.
  expect(card().className).not.toContain("overflow");
  expect(card().className).not.toContain("max-h");
  const row = pane.querySelector<HTMLElement>("[data-decision-thread-peek]")!;
  expect(row.getAttribute("data-decision-thread-peek")).toBe("2");
  expect(row.textContent).toContain("Slackbot work");
  // Docked, nothing is read yet.
  expect(read).toEqual([]);
  // None of the thread's own drawing is on the dock.
  expect(pane.querySelector("[data-decision-thread]")).toBeNull();
  expect(pane.textContent).not.toContain("one more line of a long reply - one more line of a long reply - one more line of a long reply - one more line of a long reply - one more line of a long reply - one more line of a long reply - one more line of a long reply - one more line of a long reply - one more line");
  // The sheet loads its thread beside itself and scrolls to it over two frames; both settle inside the act.
  // jsdom has no scrollIntoView, so the one put here also says what was brought into view.
  const proto = dom.window.HTMLElement.prototype as any;
  const shown: Element[] = [];
  proto.scrollIntoView = function (this: Element) { shown.push(this); };
  await act(async () => { row.click(); await new Promise((r) => setTimeout(r, 100)); });
  expect(card().classList.contains("decision-sheet")).toBe(true);
  // The sheet holds the whole thread, and opening from the row lands on it.
  expect(pane.querySelector("[data-decision-thread]")!.textContent).toContain("where can I see this review?");
  expect(shown.length).toBe(1);
  expect(shown[0] === pane.querySelector("[data-decision-thread]")).toBe(true);
  // It reads in its own cell under the reasoning, not inside the options' narrow column.
  expect(pane.querySelector(".decision-sheet-grid > .decision-sheet-thread > [data-decision-thread]")).not.toBeNull();
  expect(pane.querySelector(".decision-sheet-options [data-decision-thread]")).toBeNull();
  // Opened from the row, the thread is read, so the row's "new" count does not outlive the reading.
  expect(read).toEqual([["decision", "decision:d8"]]);
  delete proto.scrollIntoView;
  useInboxStore.setState({ decisionComments: before, markThreadRead: realMark } as any);
  await act(() => root.unmount());
});
