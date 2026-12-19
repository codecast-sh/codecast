import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { replaceGlobals } from "../../../test-helpers/globals";

// An option's meaning renders under its label, inside the row that answers
// it: the reader never matches a pill to a description printed elsewhere.
// Wraps the real renderer rather than replacing it: bun shares this mock with every later file in a run, and those read real markdown.
const RealMarkdown = (await import("../../tools/MarkdownRenderer")).MarkdownRenderer;
mock.module("../../tools/MarkdownRenderer", () => ({ MarkdownRenderer: (props: any) => <div data-md><RealMarkdown {...props} /></div> }));

import { DecisionAnswerControls } from "../DecisionAnswerControls";
import { DecisionOptionList } from "../DecisionOptionList";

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
  IS_REACT_ACT_ENVIRONMENT: true,
});
// react-dom/client decides at load whether a DOM exists, so it is loaded
// here — after the globals above — not as a static import.
const {createRoot} = await import("react-dom/client");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const options = [
  { label: "Gate the runs (Recommended)", description: "a machine wide semaphore; queued runs wait" },
  { label: "Leave the load", description: "commands stay slow when the box is saturated", cost: "nothing", risk: "flaky runs" },
  { label: "Relaunch Chrome" },
];

async function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(ui));
  return { container, unmount: () => act(() => root.unmount()) };
}

test("each row carries its label and its meaning once, and the row answers", async () => {
  const picked: number[] = [];
  const { container, unmount } = await mount(<DecisionOptionList options={options} keys onPick={(n) => picked.push(n)} compact />);
  const rows = Array.from(container.querySelectorAll("[data-option]"));
  expect(rows.map((r) => r.tagName)).toEqual(["BUTTON", "BUTTON", "BUTTON"]);
  expect(rows[0].textContent).toContain("Gate the runs");
  expect(rows[0].textContent).not.toContain("(Recommended)");
  expect(rows[0].textContent).toContain("queued runs wait");
  // Cost and risk sit in the row when the option carries them.
  expect(rows[1].textContent).toContain("cost nothing");
  expect(rows[1].textContent).toContain("risk flaky runs");
  // No description is printed anywhere but its row.
  expect(container.textContent!.split("queued runs wait").length).toBe(2);
  // The digit renders as a key cap when the keys are live.
  expect(rows[2].querySelector("kbd")!.textContent).toBe("3");
  await act(() => { (rows[1] as HTMLElement).click(); });
  expect(picked).toEqual([1]);
  unmount();
}, 30_000); // the first mount pays for loading the store under a loaded machine

test("without a pick handler the rows are plain and the number is a badge", async () => {
  const { container, unmount } = await mount(<DecisionOptionList options={options} />);
  const rows = Array.from(container.querySelectorAll("[data-option]"));
  expect(rows.map((r) => r.tagName)).toEqual(["DIV", "DIV", "DIV"]);
  expect(container.querySelector("kbd")).toBeNull();
  expect(rows[0].textContent).toContain("1");
  unmount();
});

test("the single answer controls render an open box for the person's words, then the rows, not a pill per option", async () => {
  const answers: any[] = [];
  const decision: any = { _id: "d1", options, kind: "single", status: "pending", blocking: false, default_option: 1 };
  const { container, unmount } = await mount(<DecisionAnswerControls decision={decision} onAnswer={(a) => answers.push(a)} keys recommendation={0} size="compact" />);
  const rows = Array.from(container.querySelectorAll("[data-option]"));
  expect(rows.length).toBe(3);
  expect(rows[0].textContent).toContain("recommended");
  expect(rows[1].textContent).toContain("Proceeding with this");
  const box = container.querySelector("textarea");
  expect(box?.getAttribute("placeholder")).toContain("Answer in your own words");
  expect(!!(box!.compareDocumentPosition(rows[0]) & 4)).toBe(true); // DOCUMENT_POSITION_FOLLOWING
  await act(() => { (rows[2] as HTMLElement).click(); });
  expect(answers).toEqual([{ index: 2 }]);
  unmount();
});

test("a run's gate takes only its options: no typed answer line, and t opens no box", async () => {
  const decision: any = { _id: "d-gate", options, kind: "single", status: "pending", blocking: true, workflow_run_id: "run1" };
  const { container, unmount } = await mount(<DecisionAnswerControls decision={decision} onAnswer={() => {}} keys />);
  expect(container.querySelectorAll("[data-option]").length).toBe(3);
  expect(container.textContent).not.toContain("answer in your own words");
  await act(() => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "t", bubbles: true })); });
  expect(container.querySelector("textarea")).toBeNull();
  unmount();
});

test("a presenter's Revise note box is open before the options, Revise sends nothing while it is empty, and the note answers the option", async () => {
  const answers: any[] = [];
  const shipNoRevise = [{ label: "Ship: retries go live" }, { label: "No: keep one try" }, { label: "Revise: tell the builder what to change" }];
  const decision: any = { _id: "d-revise", options: shipNoRevise, kind: "single", status: "pending", blocking: true, workflow_run_id: "run2" };
  const { container, unmount } = await mount(<DecisionAnswerControls decision={decision} onAnswer={(a) => answers.push(a)} />);
  const rows = Array.from(container.querySelectorAll("[data-option]"));
  // A gate takes no free words, so its Revise note is the free answer: open, ahead of the options (CC-design-5).
  const box = container.querySelector("[data-revise-note] textarea") as HTMLTextAreaElement;
  expect(box).not.toBeNull();
  expect(!!(box.compareDocumentPosition(rows[0]) & 4)).toBe(true); // DOCUMENT_POSITION_FOLLOWING
  await act(() => { (rows[2] as HTMLElement).click(); });
  expect(answers).toEqual([]);
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Cap retries at three");
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  const send = Array.from(container.querySelectorAll("[data-revise-note] button")).find((b) => b.textContent!.includes("Send back")) as HTMLButtonElement;
  expect(send.disabled).toBe(false);
  await act(() => { send.click(); });
  expect(answers).toEqual([{ index: 2, text: "Revise: Cap retries at three" }]);
  // A note still in the box holds Ship, so a press never drops it; cleared, Ship answers in one press.
  expect((rows[0] as HTMLButtonElement).disabled).toBe(true);
  await act(() => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(box, "");
    box.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(() => { (rows[0] as HTMLElement).click(); });
  expect(answers[1]).toEqual({ index: 0 });
  unmount();
});

test("a permission ask (decide --run) reads Yes and Not now, and answers by the stored option", async () => {
  const answers: any[] = [];
  const decision: any = { _id: "d-run", options: [{ label: "Approve" }, { label: "Decline" }], kind: "single", status: "pending", blocking: true, run: { argv: ["role", "grant"], state: "waiting" } };
  const { container, unmount } = await mount(<DecisionAnswerControls decision={decision} onAnswer={(a) => answers.push(a)} />);
  const rows = Array.from(container.querySelectorAll("[data-option]"));
  expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("Yes"), expect.stringContaining("Not now")]);
  expect(container.textContent).not.toContain("Approve");
  expect(container.textContent).not.toContain("Decline");
  await act(() => { (rows[1] as HTMLElement).click(); });
  expect(answers).toEqual([{ index: 1 }]);
  unmount();
});

test("the queue card and the document page have no option list of their own", () => {
  const web = join(import.meta.dir, "..", "..");
  const card = readFileSync(join(web, "SessionDecisionCard.tsx"), "utf8");
  const doc = readFileSync(join(web, "decisions", "DecisionDocument.tsx"), "utf8");
  expect(card).toContain("<DecisionOptionList");
  expect(card).not.toContain("→");
  expect(doc).toContain("<DecisionOptionList");
  expect(doc).not.toMatch(/decision\.options\.map\(\(o, i\)/);
});

test("ticks on a multi survive the controls unmounting (a folded card) and clear on answer", async () => {
  const { useInboxStore } = await import("../../../store/inboxStore");
  const decision: any = { _id: "d-fold", conversation_id: "c1", question: "Which?", options, kind: "multi", status: "pending", blocking: true };
  useInboxStore.setState((s: any) => ({ sessionDecisions: { ...s.sessionDecisions, [decision._id]: decision } }));
  const answers: any[] = [];
  const onAnswer = (a: any) => { answers.push(a); useInboxStore.getState().answerDecision(decision._id, a); };
  const ticked = (c: HTMLElement) => Array.from(c.querySelectorAll("[data-option]")).map((r) => !!r.querySelector(".text-sol-green"));

  const first = await mount(<DecisionAnswerControls decision={decision} onAnswer={onAnswer} />);
  const rows = first.container.querySelectorAll("[data-option]");
  await act(() => { (rows[0] as HTMLElement).click(); (rows[2] as HTMLElement).click(); });
  expect(ticked(first.container)).toEqual([true, false, true]);
  first.unmount();

  const second = await mount(<DecisionAnswerControls decision={decision} onAnswer={onAnswer} />);
  expect(ticked(second.container)).toEqual([true, false, true]);
  const send = Array.from(second.container.querySelectorAll("button")).find((b) => b.textContent?.includes("Send this answer"))!;
  await act(() => { send.click(); });
  expect(answers).toEqual([{ json: [0, 2] }]);
  expect(useInboxStore.getState().drafts["decision:d-fold"]).toBeUndefined();
  second.unmount();
}, 30_000);
