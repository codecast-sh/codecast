// The queue's row buttons were drawn on hover only, so a touch screen could not
// move, merge, send or remove a queued message. A tap on a row opens its
// buttons, one row at a time, and only sharedQueue.css (hover: none) acts on it.
// Run: bun test components/conversation/__tests__/sharedQueueTap.mount.test.tsx
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import type { Root } from "react-dom/client";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { replaceGlobals } from "../../../test-helpers/globals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { SharedQueue } = await import("../SharedQueue");

const CONV = "tapqueue".padEnd(32, "0");
const row = (id: string, at: number) => ({ message_id: id, created_at: at, queue_at: at, status: "held", queued: true, content: `message ${id}`, from_user_id: "u-me", from_name: "Mia" });
const before = useInboxStore.getState();
let root: Root;
const box = document.createElement("div");
document.body.appendChild(box);

beforeEach(() => {
  useInboxStore.setState({ currentUser: { _id: "u-me" }, pendingMessageStatus: { [CONV]: { inflight: [row("a", 1), row("b", 2)] } } } as any);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useInboxStore.setState({ currentUser: before.currentUser, pendingMessageStatus: before.pendingMessageStatus, reorderQueued: before.reorderQueued } as any);
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const mount = async (canSteerQueue = true) => {
  root = createRoot(box);
  await act(async () => root.render(<SharedQueue conversationId={CONV} canSteerQueue={canSteerQueue} />));
};
const at = (id: string) => box.querySelector(`[data-sv-queue-row="${id}"]`)!;
const tap = (el: Element) => act(async () => { el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
const open = () => [...box.querySelectorAll("[data-tapped]")].map((el) => el.getAttribute("data-sv-queue-row"));

test("a tap opens one row's buttons, a tap on another moves them, a second tap closes them", async () => {
  await mount();
  expect(open()).toEqual([]);
  await tap(at("a").querySelector("[data-sv-queue-text]")!);
  expect(open()).toEqual(["a"]);
  await tap(at("b"));
  expect(open()).toEqual(["b"]);
  await tap(at("b"));
  expect(open()).toEqual([]);
});

test("a button in an open row does its own job and leaves the row open", async () => {
  const moves: unknown[][] = [];
  useInboxStore.setState({ reorderQueued: (...args: unknown[]) => { moves.push(args); } } as any);
  await mount();
  await tap(at("b"));
  await tap(at("b").querySelector('[aria-label="Move up"] svg')!);
  expect(moves).toEqual([[CONV, "b", "a"]]);
  expect(open()).toEqual(["b"]);
});

test("a reader who may not steer the queue has no buttons to open", async () => {
  await mount(false);
  await tap(at("a"));
  expect(open()).toEqual([]);
  expect(box.querySelector("[data-sv-queue-actions]")).toBeNull();
});

test("only a screen with no hover is styled, a closed row takes no taps, and a finger gets 44px", () => {
  const style = document.createElement("style");
  style.textContent = readFileSync(join(import.meta.dir, "../sharedQueue.css"), "utf8");
  document.head.appendChild(style);
  const media = [...style.sheet!.cssRules] as CSSMediaRule[];
  expect(media.map((m) => m.media.mediaText)).toEqual(["(hover: none)", "(hover: none) and (pointer: coarse)"]);
  const [noHover, finger] = media.map((m) => [...m.cssRules] as CSSStyleRule[]);
  const closed = noHover.find((r) => r.selectorText.includes(":not([data-tapped])"))!;
  expect([closed.style.opacity, closed.style.pointerEvents]).toEqual(["0", "none"]);
  expect(closed.selectorText).toContain(":not(:focus-within)");
  const button = finger.find((r) => r.selectorText === "[data-sv-queue-actions] > button")!;
  expect([button.style.minWidth, button.style.height]).toEqual(["44px", "44px"]);
  style.remove();
});
