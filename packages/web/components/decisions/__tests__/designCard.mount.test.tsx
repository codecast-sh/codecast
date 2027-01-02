import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// A design card (contracts/designCard): answered from its pictures, on the
// controls every surface draws.
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));

import { useInboxStore, type SessionDecisionItem, type DecisionAnswerInput } from "../../../store/inboxStore";
import { DecisionAnswerControls } from "../DecisionAnswerControls";
import { DecisionCompactCardView } from "../DecisionCompactCard";
import { DesignStrip } from "../DesignStage";
import { OptionPages } from "../OptionPages";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  KeyboardEvent: dom.window.KeyboardEvent,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const shot = (name: string, width = 390, height = 760, label?: string) => ({ src: `https://pics.test/${name}.png`, alt: `${name} screen`, width, height, ...(label ? { label } : {}) });
let n = 0;
const card = (over: Partial<SessionDecisionItem>): SessionDecisionItem => ({
  _id: `d-design-${++n}`, short_id: `sd-${n}`, conversation_id: "c1", session_id: "s1", question: "Which page do people see first?",
  options: [{ label: "Big photo", shots: [shot("photo")] }, { label: "Name card", shots: [shot("name")], page_slug: "proto" }, { label: "Neither" }],
  blocking: true, status: "pending", created_at: 1, ...over,
}) as SessionDecisionItem;

beforeEach(() => {
  document.body.innerHTML = "";
  useInboxStore.setState({ drafts: {}, pageEmbeds: { proto: { slug: "proto", title: "Prototype", version: 2 } } } as any);
});

async function mount(ui: React.ReactNode) {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => root.render(ui));
  return { el, unmount: () => act(async () => root.unmount()) };
}
const controls = async (decision: SessionDecisionItem) => {
  const sent: DecisionAnswerInput[] = [];
  const m = await mount(<DecisionAnswerControls decision={decision} onAnswer={(i) => sent.push(i)} keys />);
  return { ...m, sent };
};
const $ = (q: string) => document.querySelector(q) as HTMLElement;
const click = (q: string) => act(async () => $(q).click());
const key = (k: string, target: EventTarget = document.body) => act(async () => { target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
const type = (q: string, text: string) => act(async () => {
  const box = $(q) as HTMLTextAreaElement;
  Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
  box.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
});

test("versions stand side by side, each with its pick under it; a pick answers with that option", async () => {
  const { sent, unmount } = await controls(card({}));
  const versions = [...document.querySelectorAll(".design-version")];
  expect(versions.map((v) => v.querySelector("img")!.getAttribute("alt"))).toEqual(["photo screen", "name screen"]);
  // The picture first, its button straight after it.
  expect(versions[1]!.children[1]!.getAttribute("data-option-answer")).toBe("1");
  expect($("[data-option-list]")).toBeNull();
  // An option with no picture sits in the foot.
  expect($('[data-design-foot] [data-option-answer="2"]').textContent).toContain("Neither");
  await click('.design-version [data-option-answer="1"]');
  expect(sent).toEqual([{ index: 1, presence: undefined }]);
  await unmount();
});

test("a digit answers", async () => {
  const { sent, unmount } = await controls(card({}));
  await key("1");
  expect(sent.map((s) => (s as any).index)).toEqual([0]);
  await unmount();
});

test("one design to ship: its screens fill the stage and its own answer comes first in the foot", async () => {
  const { sent, unmount } = await controls(card({ options: [
    { label: "Ship :: live".split(" ::")[0]!, shots: [shot("desk", 1280, 800, "Desktop"), shot("phone", 390, 760, "Phone")] },
    { label: "No" }, { label: "Revise" },
  ] }));
  expect([...document.querySelectorAll(".design-screen img")].map((s) => s.getAttribute("alt"))).toEqual(["desk screen", "phone screen"]);
  const foot = [...document.querySelectorAll("[data-design-foot] [data-option-answer]")].map((b) => b.getAttribute("data-option-answer"));
  // The open line is the Revise, so it has no button of its own.
  expect(foot).toEqual(["0", "1"]);
  await type("[data-design-words-box]", "bigger map");
  await click("[data-design-send]");
  expect(sent).toEqual([{ index: 2, text: "Revise: bigger map" }]);
  await unmount();
});

test("typed words go with whichever answer is pressed: in the foot, under a version, by digit, and on a run's gate", async () => {
  const ship = [{ label: "[S] Ship", shots: [shot("desk", 1280, 800)] }, { label: "No" }, { label: "Revise" }];
  const press = async (row: SessionDecisionItem, go: () => Promise<unknown>) => {
    const { sent, unmount } = await controls(row);
    await type("[data-design-words-box]", " bigger map ");
    await go();
    await unmount();
    return sent;
  };
  const answer = (index: number, text: string) => [{ index, text, presence: undefined }];
  expect(await press(card({ _id: "w1", options: ship }), () => click('[data-option-answer="0"]'))).toEqual(answer(0, "Ship: bigger map"));
  expect(await press(card({ _id: "w2", options: ship }), () => click('[data-option-answer="1"]'))).toEqual(answer(1, "No: bigger map"));
  expect(await press(card({ _id: "w3" }), () => click('.design-version [data-option-answer="1"]'))).toEqual(answer(1, `${card({}).options[1]!.label}: bigger map`));
  expect(await press(card({ _id: "w4", options: ship }), () => key("1"))).toEqual(answer(0, "Ship: bigger map"));
  expect(await press(card({ _id: "w5", options: ship, workflow_run_id: "run1" }), () => click('[data-option-answer="0"]'))).toEqual(answer(0, "Ship: bigger map"));
});

test("described answers stand together, the design's own first wherever the card lists it, each description whole on hover", async () => {
  const { unmount } = await controls(card({ options: [
    { label: "Drop", description: "no ranking and no survey" },
    { label: "Build", description: "the page and form get built", shots: [shot("desk", 1280, 800)] },
    { label: "Change", description: "tell me what to change" },
  ] }));
  const answers = [...$(".design-answers").children] as HTMLElement[];
  expect(answers.map((b) => b.getAttribute("data-option-answer"))).toEqual(["1", "0", "2"]);
  expect(answers[0]!.hasAttribute("data-filled")).toBe(true);
  expect(answers[0]!.title).toBe("the page and form get built");
  expect($("[data-design-foot]").hasAttribute("data-described")).toBe(true);
  await unmount();
});

test("with no Revise option, typed words go as the person's own answer", async () => {
  const { sent, unmount } = await controls(card({}));
  await type("[data-design-words-box]", "mix the two");
  await key("Enter", $("[data-design-words-box]"));
  expect(sent).toEqual([{ text: "mix the two" }]);
  await unmount();
});

test("a run's gate takes its Revise note in the same line, and no free words", async () => {
  const gate = (options: SessionDecisionItem["options"]) => card({ workflow_run_id: "run1", options });
  const a = await controls(gate([{ label: "Ship", shots: [shot("desk", 1280, 800)] }, { label: "Revise" }]));
  await type("[data-design-words-box]", "less text");
  await key("Enter", $("[data-design-words-box]"));
  expect(a.sent).toEqual([{ index: 1, text: "Revise: less text" }]);
  await a.unmount();
  const b = await controls(gate([{ label: "Ship", shots: [shot("desk", 1280, 800)] }, { label: "No" }]));
  expect($("[data-design-words-box]")).toBeNull();
  await b.unmount();
});

test("a multi ticks pictures and sends them together", async () => {
  const { sent, unmount } = await controls(card({ kind: "multi" }));
  await click('[data-option-answer="1"]');
  await key("1");
  expect(sent).toEqual([]);
  expect($('[data-design-option="1"]').getAttribute("data-picked")).toBe("true");
  await key("Enter");
  expect(sent).toEqual([{ json: [0, 1] }]);
  await unmount();
});

test("full size: arrows step the versions, today's first, and the version is picked there", async () => {
  const { sent, unmount } = await controls(card({ today_shots: [shot("today")] }));
  await click('[data-design-option="0"] .design-shot-open');
  expect($('[aria-modal="true"]')).not.toBeNull();
  const picture = () => $("[data-design-picture] img").getAttribute("alt");
  expect([...document.querySelectorAll("[data-design-frame]")].map((b) => b.textContent)).toEqual(["Today", "Big photo", "Name card"]);
  expect(picture()).toBe("photo screen");
  await key("ArrowLeft");
  expect(picture()).toBe("today screen");
  expect($("[data-design-pick]")).toBeNull();
  // The card's digits stand down behind it.
  await key("1");
  expect(sent).toEqual([]);
  await key("ArrowRight"); await key("ArrowRight");
  expect(picture()).toBe("name screen");
  await click("[data-design-pick]");
  expect(sent.map((s) => (s as any).index)).toEqual([1]);
  expect($("[data-design-viewer]")).toBeNull();
  await unmount();
});

test("the pictures take the height the pane leaves them, so every pick shows", async () => {
  // jsdom lays nothing out: a 1000 by 600 pane with the stage 100 down, and picks 48 tall.
  const proto = dom.window.HTMLElement.prototype;
  const own = (k: string) => Object.getOwnPropertyDescriptor(proto, k) ?? Object.getOwnPropertyDescriptor(dom.window.Element.prototype, k);
  const was = { offsetHeight: own("offsetHeight")!, clientWidth: own("clientWidth")!, clientHeight: own("clientHeight")!, getBoundingClientRect: own("getBoundingClientRect")! };
  let tall = 600;
  const get = (f: (el: HTMLElement) => number) => ({ configurable: true, get(this: HTMLElement) { return f(this); } });
  Object.defineProperties(proto, {
    offsetHeight: get((el) => (el.classList.contains("design-pick") ? 48 : el.classList.contains("design-more") ? 64 : 0)),
    clientWidth: get(() => 1000),
    clientHeight: get(() => tall),
    getBoundingClientRect: { configurable: true, value(this: HTMLElement) { return { top: this.classList.contains("design-stage") ? 100 : 0 }; } },
  });
  try {
    const pane = (d: SessionDecisionItem) => <div style={{ overflowY: "auto" }}><DecisionAnswerControls decision={d} onAnswer={() => {}} /></div>;
    const m = await mount(pane(card({})));
    const style = () => $(".design-stage").style;
    expect(style().getPropertyValue("--design-columns")).toBe("2");
    // 600, less 100 above, the pick and its gap (60) and the air under it (12).
    expect(style().getPropertyValue("--design-picture")).toBe("428px");
    await m.unmount();
    // Four wide versions take two rows, and the first row's further pictures (64 and their gap) come off both.
    tall = 800;
    const two = [shot("a", 1280, 800), shot("b", 1280, 800)];
    const four = await mount(pane(card({ options: ["A", "B", "C", "D"].map((label) => ({ label, shots: two })) })));
    expect(style().getPropertyValue("--design-columns")).toBe("2");
    expect(style().getPropertyValue("--design-picture")).toBe("246px");
    await four.unmount();
  } finally {
    for (const [k, d] of Object.entries(was)) Object.defineProperty(proto, k, d);
  }
});

test("a folded card names each version, opens it full size, and is answered there", async () => {
  const sent: number[] = [];
  const m = await mount(<DesignStrip decision={card({})} pick={{ onPick: (i) => sent.push(i) }} />);
  expect([...document.querySelectorAll("[data-design-tile]")].map((b) => b.textContent)).toEqual(["Big photo", "Name card"]);
  await click('[data-design-tile="1"]');
  expect($("[data-design-picture] img").getAttribute("alt")).toBe("name screen");
  await click("[data-design-pick]");
  expect(sent).toEqual([1]);
  expect($("[data-design-viewer]")).toBeNull();
  await m.unmount();
});

test("a folded card of one design names its screens", async () => {
  const m = await mount(<DesignStrip decision={card({ options: [{ label: "Ship", shots: [shot("desk", 1280, 800, "Desktop"), shot("phone", 390, 760, "Phone")] }, { label: "No" }] })} />);
  expect([...document.querySelectorAll("[data-design-tile]")].map((b) => b.textContent)).toEqual(["Desktop", "Phone"]);
  await m.unmount();
});

test("Escape closes the full size view and nothing under it", async () => {
  const { sent, unmount } = await controls(card({}));
  let under = 0;
  const listen = () => { under++; };
  window.addEventListener("keydown", listen);
  await click(".design-shot-open");
  await key("Escape");
  expect($("[data-design-viewer]")).toBeNull();
  expect(under).toBe(0);
  expect(sent).toEqual([]);
  window.removeEventListener("keydown", listen);
  await unmount();
});

test("a version with a page opens it usable, one tap from its picture, and keeps it while the person looks elsewhere", async () => {
  const { unmount } = await controls(card({}));
  expect($('[data-design-option="0"] [data-design-try]')).toBeNull();
  await click('[data-design-option="1"] [data-design-try]');
  const page = () => $('[data-design-page="proto"]');
  expect(page().querySelector("iframe")!.getAttribute("src")).toContain("/cli/a/proto?");
  expect(page().hasAttribute("data-phone")).toBe(true);
  const frame = page().querySelector("iframe");
  // The message embed's class keeps a frame invisible until that embed says it loaded.
  expect(frame!.className).not.toContain("page-embed");
  await click("[data-design-live]");
  expect(page().hidden).toBe(true);
  expect($("[data-design-picture] img").getAttribute("alt")).toBe("name screen");
  await key("ArrowLeft"); await key("ArrowRight"); await click("[data-design-live]");
  expect(page().hidden).toBe(false);
  expect(page().querySelector("iframe")).toBe(frame);
  await unmount();
});

test("an option with only a prototype shows the page, never an empty tile", async () => {
  const { unmount } = await controls(card({ options: [{ label: "A", shots: [], page_slug: "proto" }, { label: "B", shots: [shot("b")] }] }));
  expect($('[data-design-option="0"] .design-shot-open img').getAttribute("src")).toContain("/cli/a/proto?thumb=1");
  await click('[data-design-option="0"] .design-shot-open');
  expect($('[data-design-page="proto"]').hidden).toBe(false);
  await unmount();
});

test("today and new flip in the same frame", async () => {
  const { unmount } = await controls(card({ options: [{ label: "Ship", shots: [shot("new")] }, { label: "No" }], today_shots: [shot("old")] }));
  const box = $(".design-shot");
  await click(".design-flip button");
  expect(box.querySelector("img")!.getAttribute("alt")).toBe("old screen");
  expect($(".design-shot")).toBe(box);
  await unmount();
});

test("today shows over a prototype too, beside a version with a picture, and new brings the prototype back", async () => {
  const { unmount } = await controls(card({ options: [{ label: "A", shots: [], page_slug: "proto" }, { label: "B", shots: [shot("b"), shot("b2")] }], today_shots: [shot("old")] }));
  await click(".design-flip button");
  expect([...document.querySelectorAll(".design-shot img")].map((i) => i.getAttribute("alt"))).toEqual(["old screen", "old screen"]);
  expect(document.querySelector("[data-design-try]")).toBeNull();
  expect(document.querySelectorAll(".design-more img")).toHaveLength(0);
  await click('[data-design-option="0"] .design-shot-open');
  expect($("[data-design-picture] img").getAttribute("alt")).toBe("old screen");
  await act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape" })); });
  await click(".design-flip button:last-child");
  expect($('[data-design-option="0"] .design-shot-open img').getAttribute("src")).toContain("/cli/a/proto?thumb=1");
  expect(document.querySelector("[data-design-try]")).not.toBeNull();
  await unmount();
});

test("a new screen that is not there today says so", async () => {
  const { unmount } = await controls(card({ options: [{ label: "Ship", shots: [shot("new"), shot("extra")] }, { label: "No" }], today_shots: [shot("old")] }));
  await click(".design-flip button");
  expect([...document.querySelectorAll(".design-shot img")].map((i) => i.getAttribute("alt"))).toEqual(["old screen"]);
  expect(document.querySelectorAll("[data-design-absent]")).toHaveLength(1);
  await unmount();
});

test("answered: the stage is a record, the pick marked and nothing to press but the pictures", async () => {
  const { unmount } = await mount(<OptionPages decision={card({ status: "answered", answer_index: 1 })} chosen={new Set([1])} />);
  expect($("[data-option-answer]")).toBeNull();
  expect($('[data-design-option="1"]').getAttribute("data-picked")).toBe("true");
  expect($('[data-design-option="0"]').hasAttribute("data-faded")).toBe(true);
  await unmount();
});

test("the compact card leads with the question and the pictures, its words behind one icon, its facts after", async () => {
  const d = card({ context_md: "People do not know who is calling." });
  const { el, unmount } = await mount(<MemoryRouter><DecisionCompactCardView decision={d} now={2} onAnswer={() => {}} onDismiss={() => {}} onJumpToAsk={() => {}} talk={false} /></MemoryRouter>);
  expect(el.textContent!.indexOf("Which page")).toBeLessThan(el.textContent!.indexOf("asked"));
  const order = el.querySelector("[data-design-stage]")!.compareDocumentPosition(el.querySelector("[data-design-head]")!);
  expect(order & 2).toBe(2);
  expect(el.textContent).not.toContain("who is calling");
  await click(".design-info");
  expect(el.textContent).toContain("who is calling");
  // The question is there once, and so are the answers.
  expect(el.querySelectorAll(".decision-question").length).toBe(1);
  expect(el.querySelectorAll('[data-option-answer="0"]').length).toBe(1);
  await unmount();
});
