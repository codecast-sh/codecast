import { replaceGlobals } from "../test-helpers/globals";
import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { closeDomWindow } from "../test-helpers/domGlobals";

// ct-106924: the floating "Quote into reply" toolbar hid on any scroll in the
// window, so a scroll the person never made (a side list re-measuring, a pane
// following new content) took the toolbar away from under their selection and
// quoting took several attempts. A scroll of something that does not hold the
// selection leaves the selection where it was, so the toolbar must stay.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  ShadowRoot: dom.window.ShadowRoot,
  localStorage: dom.window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});
// jsdom does no layout: give the selection a box so it resolves to an anchor.
let selTop = 200;
(dom.window.Range.prototype as any).getBoundingClientRect = () => ({ left: 100, top: selTop, width: 80, height: 16, right: 180, bottom: selTop + 16, x: 100, y: selTop });
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const { SelectionQuoteToolbar } = await import("./SelectionQuoteToolbar");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("a scroll elsewhere in the window keeps the Quote into reply toolbar on screen", async () => {
  document.body.innerHTML = `
    <div id="sidebar" style="overflow:auto"><div>other sessions</div></div>
    <div id="transcript"><div id="msg-m1"><div class="cc-msg-review"><div class="cc-content"><p id="para">A paragraph the person wants to quote.</p></div></div></div></div>
    <div id="host"></div>`;
  const root = createRoot(document.getElementById("host")!);
  act(() => root.render(<SelectionQuoteToolbar conversationId="conv1" />));

  // The person selects the paragraph.
  const range = document.createRange();
  range.selectNodeContents(document.getElementById("para")!.firstChild!);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  await act(async () => {
    document.dispatchEvent(new dom.window.Event("selectionchange"));
    document.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true }));
    await wait(200);
  });
  expect(document.querySelector(".cc-sel-toolbar")?.textContent).toContain("Quote into reply");

  // Something they did not touch scrolls: a side list, not the transcript.
  await act(async () => {
    document.getElementById("sidebar")!.dispatchEvent(new dom.window.Event("scroll"));
    await wait(10);
  });
  expect(window.getSelection()!.toString()).toContain("A paragraph");
  expect(document.querySelector(".cc-sel-toolbar")).not.toBeNull();

  act(() => root.unmount());
});

test("scrolling the transcript that holds the selection moves the toolbar with it", async () => {
  selTop = 200;
  document.body.innerHTML = `
    <div id="transcript" style="overflow:auto"><div id="msg-m1"><div class="cc-msg-review"><div class="cc-content"><p id="para">A paragraph the person wants to quote.</p></div></div></div></div>
    <div id="host"></div>`;
  const root = createRoot(document.getElementById("host")!);
  act(() => root.render(<SelectionQuoteToolbar conversationId="conv1" />));

  const range = document.createRange();
  range.selectNodeContents(document.getElementById("para")!.firstChild!);
  const sel = window.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  await act(async () => {
    document.dispatchEvent(new dom.window.Event("selectionchange"));
    document.dispatchEvent(new dom.window.MouseEvent("mouseup", { bubbles: true }));
    await wait(200);
  });
  const toolbar = () => document.querySelector(".cc-sel-toolbar") as HTMLElement | null;
  expect(toolbar()?.style.top).toBe("192px");

  // The transcript scrolls 60px: the selection moves up, and the toolbar follows it.
  selTop = 140;
  await act(async () => {
    document.getElementById("transcript")!.dispatchEvent(new dom.window.Event("scroll"));
    await wait(50);
  });
  expect(toolbar()?.style.top).toBe("132px");

  act(() => root.unmount());
});
