import { afterAll, expect, mock, test } from "bun:test";
import { act, useState } from "react";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CARD_DECISION_OPTIONS, type ChangeCard } from "@codecast/shared/contracts/changeCard";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { priorityCardFixture } from "../__fixtures__/priorityCard.fixture";

// CC-design-5 (ct-114662): wherever the product asks a person something, the
// most visible way to respond is their own words, or opening the session
// behind the question; the options are shortcuts beside that. So on every
// card that draws a question, a box to type in is there before anyone clicks,
// ahead of the first option, and a card that takes no words leads with a
// button that opens the session.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
const realConvexUrl = { ...(await import("../../../lib/convexUrl")) };
mock.module("../../../lib/convexUrl", () => ({ ...realConvexUrl, CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
const realNoThrow = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...realNoThrow, useQueryNoThrow: () => ({ data: undefined, error: null }) }));
const realPerms = { ...(await import("../../../hooks/useSyncPendingPermissions")) };
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ ...realPerms, usePendingPermissions: () => undefined }));
const realJump = { ...(await import("../../../hooks/useJumpToDecisionAsk")) };
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ ...realJump, useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
const realEmbed = { ...(await import("../../PublishedPageEmbed")) };
mock.module("../../PublishedPageEmbed", () => ({ ...realEmbed, PublishedPageEmbed: () => null }));
// Spread the real module: bun shares this mock with every later file in a run.
const realWorkflows = await import("../../../hooks/useSyncWorkflows");
mock.module("../../../hooks/useSyncWorkflows", () => ({ ...realWorkflows, useSyncWorkflowRun: () => ({ ready: true }) }));
// Wraps the real renderer rather than replacing it: bun shares this mock with every later file in a run, and those read real markdown.
const RealMarkdown = (await import("../../tools/MarkdownRenderer")).MarkdownRenderer;
mock.module("../../tools/MarkdownRenderer", () => ({ MarkdownRenderer: (props: any) => <div data-md><RealMarkdown {...props} /></div> }));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/questions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent,
  MutationObserver: dom.window.MutationObserver,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  FocusEvent: dom.window.FocusEvent,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
// react-dom/client decides at load whether a DOM exists, so it is loaded
// here — after the globals above — not as a static import.
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { ModernDecisionDock } = await import("../../conversation/ModernDecisionDock");
const { SessionDecisionCard } = await import("../../SessionDecisionCard");
const { DecisionCompactCard } = await import("../DecisionCompactCard");
const { DecisionAnswerControls } = await import("../DecisionAnswerControls");
const { PriorityChangeCard } = await import("../PriorityChangeCard");
const { useInboxStore } = await import("../../../store/inboxStore");
const { ThemeContext } = await import("../../ThemeProvider");

const convex = offlineConvexClient("https://example.convex.cloud");
afterAll(() => { void convex.close(); closeDomWindow(dom); restoreGlobals(); });

async function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={convex}><MemoryRouter>{ui}</MemoryRouter></ConvexProvider>));
  return { container, unmount: () => act(() => root.unmount()) };
}

// A place to type: a box, or the talk-to-the-session thread, whose composer is
// open in the app but waits on its comments query here.
const TYPING = "textarea, input:not([type=checkbox]):not([type=radio]):not([type=hidden]), [contenteditable=true], [data-decision-thread]";
const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
const typeInto = (box: HTMLTextAreaElement | HTMLInputElement, text: string) => act(() => {
  const proto = box.tagName === "TEXTAREA" ? dom.window.HTMLTextAreaElement.prototype : dom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(box, text);
  box.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
});
const press = (key: string, target: EventTarget = window) =>
  act(() => { target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key, bubbles: true })); });
const settle = () => act(() => new Promise((r) => setTimeout(r, 5)));

/** The first box to type in, which must be there unopened and ahead of `firstOption`. */
function wordsFirst(container: HTMLElement, firstOption: Element | null) {
  expect(firstOption).not.toBeNull();
  const box = container.querySelector(TYPING);
  expect(box).not.toBeNull(); // open without a click
  expect(before(box!, firstOption!)).toBe(true); // ahead of the options
  return box as HTMLTextAreaElement;
}
/** The low "Or answer in your own words" link is not how a free answer is offered any more. */
const noTypeAnswerLink = (container: HTMLElement) =>
  expect(Array.from(container.querySelectorAll("button")).some((b) => /answer in your own words/i.test(b.textContent ?? ""))).toBe(false);

const options = [
  { label: "Ship it and run the backfill", description: "clears the stale flag on 110 contacts" },
  { label: "Ship it, hold the backfill", description: "the code path is fixed from now on" },
];

test("the principles name the rule", () => {
  const doc = readFileSync(join(import.meta.dir, "../../../../../docs/line/principles.md"), "utf8");
  const design = doc.slice(doc.indexOf("## Design"), doc.indexOf("## Product"));
  expect(design).toContain("### CC-design-5");
  const rule = design.slice(design.indexOf("### CC-design-5"));
  expect(rule).toContain("codecast/b2a3d34d");
  expect(rule).toContain("codecast/7f1330b9");
  expect(rule).toContain("codecast/3904ca65");
});

test("the conversation's decision dock: the words box comes before the options", async () => {
  function Dock({ sent }: { sent: string[] }) {
    const [text, setText] = useState("");
    return (
      <ModernDecisionDock
        question="Ship the bounce guard?"
        options={options.map((o, index) => ({ ...o, index }))}
        recommended={0}
        held={() => false}
        onAnswer={() => {}}
        text={text}
        onText={setText}
        onAnswerText={(t) => sent.push(t)}
        onOpen={() => {}}
        answerable
      />
    );
  }
  const sent: string[] = [];
  const { container, unmount } = await mount(<Dock sent={sent} />);
  wordsFirst(container, container.querySelector("[data-decision-options] button"));
  unmount();
}, 30_000); // the first mount pays for loading the store under a loaded machine

const sessionItem: any = {
  key: "decide:d1",
  source: "decide",
  conversationId: "c1",
  decisionId: "d1",
  question: "Run the one time root seat on prod now, or wait?",
  contextMd: "Running it now seats four workspaces.",
  options,
  blocking: true,
  createdAt: Date.now() - 60_000,
};

test("the session decision card's sheet: a box to type in leads, and the own-words link is gone", async () => {
  const { container, unmount } = await mount(<SessionDecisionCard item={sessionItem} stepper={null} />);
  expect(container.querySelector(".decision-sheet")).not.toBeNull();
  wordsFirst(container, container.querySelector("[data-option]"));
  noTypeAnswerLink(container);
  unmount();
});

test("a run's gate takes no words, so the session sheet leads with a button that opens the session", async () => {
  const row: any = { _id: "d-gate", conversation_id: "c1", question: "Approve the plan?", options: [{ label: "Approve" }, { label: "Decline" }], kind: "single", status: "pending", blocking: true, workflow_run_id: "run1", created_at: Date.now() - 60_000 };
  useInboxStore.setState((s: any) => ({ sessionDecisions: { ...s.sessionDecisions, [row._id]: row } }));
  const gate = { ...sessionItem, key: "decide:d-gate", decisionId: "d-gate", question: row.question, options: row.options, contextMd: undefined };
  const { container, unmount } = await mount(<SessionDecisionCard item={gate} stepper={null} />);
  const firstOption = container.querySelector("[data-option]");
  expect(firstOption).not.toBeNull();
  const open = Array.from(container.querySelectorAll("button")).find((b) => /open the session/i.test(b.textContent ?? ""));
  expect(open).toBeDefined();
  expect(before(open!, firstOption!)).toBe(true);
  unmount();
});

const queued: any = {
  _id: "dq1", short_id: "sd-95", conversation_id: "c1", session_id: "s1",
  question: "Ship the address keyed bounce guard and run the backfill?",
  options, blocking: true, status: "pending", kind: "single", created_at: Date.now() - 60_000,
};

test("the decisions queue card: a box to type in leads, and the own-words link is gone", async () => {
  const { container, unmount } = await mount(<DecisionCompactCard decision={queued} />);
  wordsFirst(container, container.querySelector("[data-option]"));
  noTypeAnswerLink(container);
  unmount();
});

test("the decision page's controls: the own-words box is open before the options, t focuses it, and return sends the words", async () => {
  const answers: any[] = [];
  const page = { ...queued, _id: "dp1" };
  const { container, unmount } = await mount(<DecisionAnswerControls decision={page} onAnswer={(a) => answers.push(a)} keys />);
  const box = wordsFirst(container, container.querySelector("[data-option]"));
  noTypeAnswerLink(container);
  await press("t");
  await settle();
  expect(document.activeElement).toBe(box);
  await typeInto(box, "Hold until Monday");
  await press("Enter", box);
  expect(answers).toEqual([{ text: "Hold until Monday" }]);
  unmount();
});

const changeCard: ChangeCard = JSON.parse(readFileSync(join(import.meta.dir, "../../../../shared/contracts/__fixtures__/changeCard/card.json"), "utf-8"));
const shipDecision: any = { _id: "d-ship", conversation_id: "c1", session_id: "s1", question: changeCard.cause.title, options: CARD_DECISION_OPTIONS.map((o) => ({ ...o })), blocking: true, status: "pending", created_at: 0, card: changeCard };

test("the Ship card: the what-should-change box is open before the verdicts, and Ship stays one press", async () => {
  const answers: any[] = [];
  const { container, unmount } = await mount(<DecisionAnswerControls decision={shipDecision} onAnswer={(a) => answers.push(a)} />);
  wordsFirst(container, container.querySelector("[data-verdict]"));
  await act(() => { (container.querySelector("[data-verdict=ship]") as HTMLButtonElement).click(); });
  expect(answers).toEqual([{ index: 0 }]);
  unmount();
});

test("the Ship card: words typed in the open box go back as Revise", async () => {
  const answers: any[] = [];
  const { container, unmount } = await mount(<DecisionAnswerControls decision={{ ...shipDecision, _id: "d-ship-2" }} onAnswer={(a) => answers.push(a)} keys />);
  const box = wordsFirst(container, container.querySelector("[data-verdict]"));
  await typeInto(box, "Keep the greeting");
  await press("Enter", box);
  expect(answers).toEqual([{ index: 1, text: "Revise: Keep the greeting" }]);
  unmount();
});

// Most live Ship cards are a run's gate with no change card: they take no free
// words, so their Revise note is the free answer, and it is open first too.
const shipGate: any = { _id: "d-gate-ship", conversation_id: "c1", session_id: "s1", workflow_run_id: "run1", question: "Ship the bounce guard?", kind: "single", options: [{ label: "Ship" }, { label: "Revise" }, { label: "Drop" }], blocking: true, status: "pending", created_at: 0 };

test("a Ship gate with no change card: the what-should-change box is open before the options, Ship stays one press, and words go back as Revise", async () => {
  const answers: any[] = [];
  const { container, unmount } = await mount(<DecisionAnswerControls decision={shipGate} onAnswer={(a) => answers.push(a)} keys />);
  const box = wordsFirst(container, container.querySelector("[data-option]"));
  expect(container.querySelector("[data-revise-note] textarea")).toBe(box);
  await act(() => { (container.querySelector('[data-option="0"]') as HTMLElement).click(); });
  expect(answers).toEqual([{ index: 0 }]);
  await typeInto(box, "Keep the greeting");
  await press("Enter", box);
  expect(answers[1]).toEqual({ index: 1, text: "Revise: Keep the greeting" });
  unmount();
});

test("a Ship gate docked above the composer offers the same what-should-change box, and its words go back as Revise", async () => {
  const row = { ...shipGate, _id: "d-gate-dock", blocking: false };
  useInboxStore.setState((s: any) => ({ sessionDecisions: { ...s.sessionDecisions, [row._id]: row } }));
  const docked = { ...sessionItem, key: "decide:d-gate-dock", decisionId: row._id, question: row.question, options: row.options, blocking: false, contextMd: undefined };
  const { container, unmount } = await mount(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any}>
      <SessionDecisionCard item={docked} stepper={null} />
    </ThemeContext.Provider>,
  );
  const box = container.querySelector("[data-decision-dock] [data-decision-words]") as HTMLInputElement;
  expect(box).not.toBeNull();
  expect(box.placeholder).toContain("Revise");
  await typeInto(box, "Keep the greeting");
  await act(() => { box.form!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  expect(useInboxStore.getState().sessionDecisions[row._id]?.answer_text).toBe("Revise: Keep the greeting");
  unmount();
});

test("the priority change card: the box for the person's words is open before the answers, and Accept stays one press", async () => {
  const card = priorityChangeCardFixture();
  const answers: any[] = [];
  const { container, unmount } = await mount(<PriorityChangeCard card={card} ticked={card.suggested} onToggle={() => {}} onAnswer={(a) => answers.push(a)} />);
  const box = wordsFirst(container, container.querySelector('[data-option="0"]'));
  await act(() => { (container.querySelector('[data-option="0"]') as HTMLElement).click(); });
  expect(answers).toEqual([{ kind: "accept", ids: card.suggested }]);
  expect((container.querySelector("[data-pcc-send]") as HTMLButtonElement).disabled).toBe(true);
  await typeInto(box, "Keep checkout at #9 until the holiday freeze.");
  // Words in the box hold Accept, so a press cannot answer and drop them.
  expect((container.querySelector('[data-option="0"]') as HTMLButtonElement).disabled).toBe(true);
  await act(() => { (container.querySelector("[data-pcc-send]") as HTMLElement).click(); });
  expect(answers[1]).toEqual({ kind: "text", text: "Keep checkout at #9 until the holiday freeze." });
  unmount();
});

// The Ship / No / Revise card every session posts with `cast decide`: a single
// with a Revise option, on no run. Docked, it takes the person's own words too.
test("a docked Ship / No / Revise ask off a run offers the own-words box, and its words answer the ask", async () => {
  const row: any = { _id: "d-snr-dock", conversation_id: "c1", session_id: "s1", question: "Ship the bounce guard?", kind: "single", options: [{ label: "Ship" }, { label: "No" }, { label: "Revise" }], blocking: false, status: "pending", created_at: 0 };
  useInboxStore.setState((s: any) => ({ sessionDecisions: { ...s.sessionDecisions, [row._id]: row } }));
  const docked = { ...sessionItem, key: "decide:d-snr-dock", decisionId: row._id, question: row.question, options: row.options, blocking: false, contextMd: undefined };
  const { container, unmount } = await mount(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any}>
      <SessionDecisionCard item={docked} stepper={null} />
    </ThemeContext.Provider>,
  );
  const box = container.querySelector("[data-decision-dock] [data-decision-words]") as HTMLInputElement;
  expect(box).not.toBeNull();
  await typeInto(box, "Ship it after the holiday freeze");
  await act(() => { box.form!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); });
  expect(useInboxStore.getState().sessionDecisions[row._id]?.answer_text).toBe("Ship it after the holiday freeze");
  unmount();
});

test("on a folded design card the words typed go with the answer pressed", async () => {
  const shots = (name: string) => [{ src: `https://pics.test/${name}.png`, alt: name, width: 1280, height: 800 }];
  const options = [{ label: "Photo", shots: shots("a") }, { label: "Form", shots: shots("b") }, { label: "Revise" }];
  for (const [pressed, text] of [[0, "Photo: bigger map"], [1, "Form: bigger map"]] as const) {
    const row = { ...queued, _id: `d-design-dock-${pressed}`, options, blocking: false } as any;
    useInboxStore.setState((s: any) => ({ sessionDecisions: { ...s.sessionDecisions, [row._id]: row } }));
    const docked = { ...sessionItem, key: `decide:${row._id}`, decisionId: row._id, question: row.question, options, blocking: false, contextMd: undefined } as any;
    const { container, unmount } = await mount(
      <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} } as any}>
        <SessionDecisionCard item={docked} stepper={null} />
      </ThemeContext.Provider>,
    );
    await typeInto(container.querySelector("[data-decision-dock] [data-decision-words]") as HTMLInputElement, "bigger map");
    // Folded, it is answered from the full-size view.
    await act(() => { (container.querySelector(`[data-design-tile="${pressed}"]`) as HTMLElement).click(); });
    const pick = document.querySelector(`[data-design-viewer] [data-design-pick="${pressed}"]`) as HTMLButtonElement;
    expect(pick.disabled).toBe(false);
    await act(() => { pick.click(); });
    expect(useInboxStore.getState().sessionDecisions[row._id]).toMatchObject({ status: "answered", answer_index: pressed, answer_text: text });
    unmount();
  }
});

// Words typed in the open box are never dropped by a pick: they hold the other
// options until they are sent or cleared, and a Revise sends them.
test("words in the open box hold the other options: on a plain card, on a Ship gate, and on the Ship card", async () => {
  const answers: any[] = [];
  const plain = await mount(<DecisionAnswerControls decision={{ ...queued, _id: "dp-hold" }} onAnswer={(a) => answers.push(a)} />);
  await typeInto(plain.container.querySelector("[data-own-words] textarea") as HTMLTextAreaElement, "Hold until Monday");
  const first = plain.container.querySelector('[data-option="0"]') as HTMLButtonElement;
  expect(first.disabled).toBe(true);
  expect(first.textContent).toContain("Send or clear your words");
  plain.unmount();

  const gate = await mount(<DecisionAnswerControls decision={{ ...shipGate, _id: "d-gate-hold" }} onAnswer={(a) => answers.push(a)} />);
  await typeInto(gate.container.querySelector("[data-revise-note] textarea") as HTMLTextAreaElement, "Keep the greeting");
  expect((gate.container.querySelector('[data-option="0"]') as HTMLButtonElement).disabled).toBe(true);
  await act(() => { (gate.container.querySelector('[data-option="1"]') as HTMLElement).click(); });
  expect(answers).toEqual([{ index: 1, text: "Revise: Keep the greeting" }]);
  gate.unmount();

  const card = await mount(<DecisionAnswerControls decision={{ ...shipDecision, _id: "d-ship-hold" }} onAnswer={(a) => answers.push(a)} />);
  await typeInto(card.container.querySelector(".cc-note textarea") as HTMLTextAreaElement, "Keep the greeting");
  const ship = card.container.querySelector("[data-verdict=ship]") as HTMLButtonElement;
  expect(ship.disabled).toBe(true);
  expect(ship.title).toBe("Send or clear your words");
  // It looks held too: no recommended outline that reads as pressable.
  expect(ship.classList.contains("is-held")).toBe(true);
  expect(ship.classList.contains("is-recommended")).toBe(false);
  await act(() => { (card.container.querySelector("[data-verdict=revise]") as HTMLElement).click(); });
  expect(answers[1]).toEqual({ index: 1, text: "Revise: Keep the greeting" });
  card.unmount();
});

// The Ship / No / Revise card off a run has one open box, its own words, and that box is the Revise note:
// Revise sends what is typed there, or moves into it when it is empty; a second note box never opens.
test("a Ship / No / Revise ask off a run: Revise sends the own words, and no second box opens", async () => {
  const answers: any[] = [];
  const snr: any = { _id: "d-snr-revise", conversation_id: "c1", session_id: "s1", question: "Ship the bounce guard?", kind: "single", options: [{ label: "Ship" }, { label: "No" }, { label: "Revise" }], blocking: true, status: "pending", created_at: 0 };
  const { container, unmount } = await mount(<DecisionAnswerControls decision={snr} onAnswer={(a) => answers.push(a)} />);
  const box = wordsFirst(container, container.querySelector("[data-option]"));
  const revise = container.querySelector('[data-option="2"]') as HTMLElement;
  await act(() => { revise.click(); });
  await settle();
  expect(answers).toEqual([]);
  expect(document.activeElement).toBe(box);
  await typeInto(box, "Keep the greeting");
  expect((container.querySelector('[data-option="0"]') as HTMLButtonElement).disabled).toBe(true);
  await act(() => { revise.click(); });
  expect(answers).toEqual([{ index: 2, text: "Revise: Keep the greeting" }]);
  expect(container.querySelectorAll("textarea").length).toBe(1);
  expect(container.querySelector("[data-revise-note]")).toBeNull();
  unmount();
});

function priorityChangeCardFixture() { return priorityCardFixture; }
