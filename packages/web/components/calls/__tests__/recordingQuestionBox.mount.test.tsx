// The box the room's recording questions open in. Enter answers only a
// question that has a default (Record), and never as the repeat of the press
// that opened it; Esc closes the box and never reaches the stage behind it
// (which collapses on Esc); a press inside the control keeps it open and a
// press anywhere else closes it. Mounted in jsdom.
// Run: bun test --timeout 120000 components/calls/__tests__/recordingQuestionBox.mount.test.tsx
import { beforeAll, beforeEach, expect, test } from "bun:test";
import { installModernDom } from "../../../test-helpers/modernDom";

installModernDom("https://local.codecast.sh");

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let RecordingQuestionBox: typeof import("../RecordingMark").RecordingQuestionBox;

// The page the panel is placed in, and what the browser would say when a
// control moves: Popover watches its control with an IntersectionObserver.
let layoutMoved: Array<() => void> = [];

beforeAll(async () => {
  (globalThis as any).IntersectionObserver = class {
    constructor(cb: (entries: unknown[]) => void) {
      let first = true;
      layoutMoved.push(() => cb([{ intersectionRatio: first ? ((first = false), 1) : 0.5 }]));
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  Object.defineProperty(document.documentElement, "clientWidth", { value: 1000, configurable: true });
  Object.defineProperty(document.documentElement, "clientHeight", { value: 800, configurable: true });
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  ({ RecordingQuestionBox } = await import("../RecordingMark"));
}, 120_000);

let closes = 0;
let enters = 0;
let stage = 0;

beforeEach(() => {
  closes = enters = stage = 0;
});

function Host({ withEnter }: { withEnter: boolean }) {
  const inside = React.useRef<HTMLSpanElement>(null);
  return React.createElement(
    "span",
    { ref: inside, id: "control" },
    React.createElement("button", { id: "trigger" }, "REC"),
    React.createElement(
      RecordingQuestionBox,
      { label: "Stop recording?", place: "below", insideRef: inside, onClose: () => closes++, onEnter: withEnter ? () => enters++ : undefined },
      React.createElement("button", { id: "answer" }, "Keep recording"),
    ),
  );
}

function mount(withEnter: boolean) {
  document.body.innerHTML = "<div id='root'></div><div id='elsewhere'></div>";
  const root = createRoot(document.getElementById("root")!);
  // A stage behind the box that collapses on Esc, listening where CallStage does.
  const onKey = (e: KeyboardEvent) => e.key === "Escape" && stage++;
  window.addEventListener("keydown", onKey);
  React.act(() => root.render(React.createElement(Host, { withEnter })));
  const box = document.querySelector("[role=dialog]") as HTMLElement;
  return {
    box,
    done: () => {
      React.act(() => root.unmount());
      window.removeEventListener("keydown", onKey);
    },
  };
}

const key = (el: Element, k: string, repeat = false) =>
  React.act(() => void el.dispatchEvent(new (window as any).KeyboardEvent("keydown", { key: k, repeat, bubbles: true })));
const press = (id: string) => document.getElementById(id)!.dispatchEvent(new (window as any).Event("pointerdown", { bubbles: true }));

test("focus lands on the box, not on an answer", () => {
  const { box, done } = mount(true);
  expect(document.activeElement).toBe(box);
  done();
});

test("Enter answers a question with a default, once, and never as a held repeat", () => {
  const { box, done } = mount(true);
  key(box, "Enter", true);
  expect(enters).toBe(0);
  key(box, "Enter");
  expect(enters).toBe(1);
  // Enter on an answer button is that button's, not the box's default.
  key(document.getElementById("answer")!, "Enter");
  expect(enters).toBe(1);
  done();
});

test("without a default, Enter answers nothing", () => {
  const { box, done } = mount(false);
  key(box, "Enter");
  expect(enters).toBe(0);
  expect(closes).toBe(0);
  done();
});

test("Esc closes the box and never reaches the stage behind it", () => {
  const { box, done } = mount(false);
  key(box, "Escape");
  expect(closes).toBe(1);
  expect(stage).toBe(0);
  done();
});

test("a press on the control or in the box keeps it open; a press elsewhere closes it", async () => {
  const { done } = mount(false);
  // Popover starts listening a tick after it opens, past the press that opened it.
  await React.act(async () => void (await new Promise((r) => setTimeout(r, 5))));
  press("trigger");
  press("answer");
  expect(closes).toBe(0);
  React.act(() => void press("elsewhere"));
  expect(closes).toBe(1);
  done();
});

test("focus taken by the app behind leaves the question open", async () => {
  const { box, done } = mount(false);
  await React.act(async () => void (await new Promise((r) => setTimeout(r, 5))));
  const composer = document.createElement("input");
  document.body.append(composer);
  React.act(() => composer.focus());
  expect(document.activeElement).toBe(composer);
  expect(closes).toBe(0);
  key(box, "Escape");
  expect(closes).toBe(1);
  done();
});

/** The box opened from a control inside `className`, beside a clipped header. */
async function mountInside(className: string) {
  document.body.innerHTML = "<div id='root'></div>";
  const root = createRoot(document.getElementById("root")!);
  await React.act(async () => root.render(React.createElement("div", { id: "clip", className, style: { overflow: "hidden", fontFamily: "Guest Mono" } }, React.createElement(Host, { withEnter: false }))));
  return { box: document.querySelector("[role=dialog]") as HTMLElement, done: () => React.act(() => root.unmount()) };
}

test("the box opens outside a clipped header", async () => {
  const { box, done } = await mountInside("");
  expect(document.getElementById("clip")!.contains(box)).toBe(false);
  done();
});

test("a dark room inside the page hands the box its palette and type", async () => {
  const { box, done } = await mountInside("dark");
  expect(box.classList.contains("dark")).toBe(true);
  expect(box.style.fontFamily).toContain("Guest Mono");
  done();
});

test("dark on <html> adds nothing, so the person's colour theme stands", async () => {
  document.documentElement.classList.add("dark");
  try {
    const { box, done } = await mountInside("");
    expect(box.classList.contains("dark")).toBe(false);
    expect(box.style.fontFamily).toBe("");
    done();
  } finally {
    document.documentElement.classList.remove("dark");
  }
});

test("the box follows its control when the control moves while it is open", async () => {
  layoutMoved = [];
  let left = 142;
  const real = window.HTMLElement.prototype.getBoundingClientRect;
  window.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const [x, y, w, h] = this.id === "control" ? [left, 10, 78, 24] : [0, 0, 0, 0];
    return { x, y, left: x, top: y, right: x + w, bottom: y + h, width: w, height: h, toJSON() {} } as DOMRect;
  };
  const at = () => (document.querySelector("[data-radix-popper-content-wrapper]") as HTMLElement).style.transform;
  try {
    const { done } = await mountInside("");
    // Under the control (its bottom at 34, and an 8px gap), right edges level.
    expect(at()).toBe("translate(220px, 42px)");
    left = 315;
    await React.act(async () => {
      // The observer's first answer is where the control was; the next, that it moved.
      for (const say of [...layoutMoved, ...layoutMoved]) say();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(at()).toBe("translate(393px, 42px)");
    done();
  } finally {
    window.HTMLElement.prototype.getBoundingClientRect = real;
  }
});
