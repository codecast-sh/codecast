// ct-102693: a press on the rail's "Group by" picker cost ~300 ms of forced
// layout inside React's root pointerdown listener (replay rp-28170 3:58 and
// 4:02, /priorities). The press opens the menu, and a modal Radix menu then
// restyles the whole document while it opens: `pointer-events: none` on
// <body> and a scroll lock (a global <style> plus `data-scroll-locked` on
// <body>). On a page that size every one of those is a full-document style
// recalc, which the menu's own measuring forces synchronously. Opening a small
// menu must leave the document's styles alone.
import { afterAll, expect, test } from "bun:test";
import { act, useState } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { InboxViewMode } from "../../store/inboxStore";

const dom = new JSDOM("<!doctype html><html><head></head><body></body></html>", { pretendToBeVisual: true });
const w = dom.window as any;
const restoreGlobals = replaceGlobals({
  window: w,
  document: w.document,
  navigator: w.navigator,
  HTMLElement: w.HTMLElement,
  HTMLButtonElement: w.HTMLButtonElement,
  Element: w.Element,
  Node: w.Node,
  Event: w.Event,
  CustomEvent: w.CustomEvent,
  MouseEvent: w.MouseEvent,
  PointerEvent: w.PointerEvent ?? w.MouseEvent,
  KeyboardEvent: w.KeyboardEvent,
  FocusEvent: w.FocusEvent,
  MutationObserver: w.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  DOMRect: w.DOMRect,
  requestAnimationFrame: w.requestAnimationFrame,
  cancelAnimationFrame: w.cancelAnimationFrame,
  getComputedStyle: w.getComputedStyle,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { InboxViewPicker } = await import("../InboxViewPicker");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function Fixture() {
  const [value, setValue] = useState<InboxViewMode>("priorities");
  const [oldestFirst, setOldestFirst] = useState(false);
  return (
    <InboxViewPicker
      value={value}
      onChange={setValue}
      modes={["grouped", "priorities", "recent", "time", "bucket"]}
      oldestFirst={oldestFirst}
      onOldestFirstChange={setOldestFirst}
    />
  );
}

test("a press that opens the Group by menu leaves the document's styles alone", async () => {
  const container = document.createElement("div");
  container.id = "root";
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<Fixture />));

  const headStyles = () => [...document.head.querySelectorAll("style")].map((s) => s.textContent ?? "");
  const stylesBefore = headStyles();
  const trigger = container.querySelector<HTMLButtonElement>("[data-inbox-view-picker]")!;

  // A real mouse press, the way the replay's was: pointerdown, button 0.
  const Ctor = (w.PointerEvent ?? w.MouseEvent) as typeof MouseEvent;
  await act(async () => {
    const ev = new Ctor("pointerdown", { bubbles: true, cancelable: true, button: 0 });
    Object.defineProperty(ev, "pointerType", { value: "mouse" });
    trigger.dispatchEvent(ev);
  });

  // The press opened the menu (otherwise the rest proves nothing).
  expect(document.querySelectorAll("[data-view-option]").length).toBe(5);

  // Nothing document-wide changed to open it.
  expect({
    bodyPointerEvents: document.body.style.pointerEvents,
    bodyScrollLocked: document.body.hasAttribute("data-scroll-locked"),
    addedGlobalStyles: headStyles().filter((s) => !stylesBefore.includes(s)).map((s) => s.trim().slice(0, 60)),
  }).toEqual({ bodyPointerEvents: "", bodyScrollLocked: false, addedGlobalStyles: [] });

  await act(async () => root.unmount());
});
