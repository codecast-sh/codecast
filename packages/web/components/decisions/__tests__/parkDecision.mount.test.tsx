import { afterAll, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// Park's "Until done…" picker finds an open task, plan or decision by words or id and hands back what the park stores;
// a finished one and the decision being parked are never offered. A parked decision shows what it waits on, its note
// and Unpark; one that came back keeps its note.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const convex = offlineConvexClient();
const { MemoryRouter } = await import("react-router");
const wrap = (node: React.ReactNode) => <ConvexProvider client={convex}><MemoryRouter>{node}</MemoryRouter></ConvexProvider>;
const { useInboxStore } = await import("../../../store/inboxStore");
const { ParkOnPicker, SnoozeDecision } = await import("../SnoozeDecision");

afterAll(() => { void convex.close(); closeDomWindow(dom); restoreGlobals(); });

const ME = "u".repeat(32);
const task = (id: string, short_id: string, title: string, status: string) => ({ _id: id, short_id, title, status, workspace: `user:${ME}`, user_id: ME, updated_at: 1 });

beforeEach(() => {
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Ada" },
    tasks: { t1: task("t1", "ct-12", "Pricing experiment", "in_progress"), t2: task("t2", "ct-13", "Pricing page copy", "done") },
    sessionDecisions: {
      self: { _id: "self", short_id: "sd-1", question: "Raise the price?", status: "pending", options: [] },
      other: { _id: "other", short_id: "sd-2", question: "Which pricing tier ships first?", status: "pending", options: [] },
    },
  } as any);
});

async function mount(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(wrap(node)));
  return { container, root };
}

const type = async (input: HTMLInputElement, text: string) => {
  const set = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => { set.call(input, text); input.dispatchEvent(new dom.window.Event("input", { bubbles: true })); });
};

test("the picker finds open things by words, skips finished ones and itself, and Enter picks the highlighted one", async () => {
  const picked: unknown[] = [];
  const { container, root } = await mount(<ParkOnPicker selfId="self" onPick={(on) => picked.push(on)} onCancel={() => {}} />);
  const input = container.querySelector("[data-park-on-search]") as HTMLInputElement;
  await type(input, "pricing");
  const offered = [...container.querySelectorAll("[data-park-on]")].map((b) => b.getAttribute("data-park-on"));
  expect(offered).toEqual(["ct-12", "sd-2"]);
  await act(async () => { input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(picked).toEqual([{ kind: "task", id: "t1", ref: "ct-12", title: "Pricing experiment" }]);
  await act(() => root.unmount());
}, 30_000);

test("a parked decision shows what it waits on, its note and Unpark; one that came back keeps its note", async () => {
  const parked = { _id: "self", snoozed_until: null, parked_on: { kind: "task" as const, id: "t1", ref: "ct-12", title: "Pricing experiment" }, park_note: "waiting for the pricing experiment" };
  const { container, root } = await mount(<SnoozeDecision decision={parked} />);
  expect(container.querySelector("[data-park-facts]")?.getAttribute("data-park-facts")).toBe("parked");
  expect(container.querySelector("[data-park-note]")?.textContent).toBe("waiting for the pricing experiment");
  expect(container.querySelector("[data-decision-wake]")?.textContent).toBe("Unpark");
  await act(() => root.render(wrap(<SnoozeDecision decision={{ ...parked, parked_on: null }} />)));
  expect(container.querySelector("[data-park-facts]")?.getAttribute("data-park-facts")).toBe("back");
  expect(container.querySelector("[data-park-note]")?.textContent).toBe("waiting for the pricing experiment");
  expect(container.querySelector("[data-decision-snooze]")?.textContent).toContain("Park…");
  await act(() => root.unmount());
}, 30_000);
