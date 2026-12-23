import { afterAll, expect, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { SelectionQuoteToolbar } from "../SelectionQuoteToolbar";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const w = dom.window;
const restore = replaceGlobals({ window: w, document: w.document, navigator: w.navigator, HTMLElement: w.HTMLElement, ShadowRoot: w.ShadowRoot, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restore(); });

test("selection changes during a switch defer and coalesce layout reads", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let reads = 0;
  const original = w.getSelection;
  w.getSelection = () => ({ get rangeCount() { reads++; return 0; } }) as Selection;
  try {
    await act(async () => root.render(<SelectionQuoteToolbar conversationId="session-a" />));
    await act(async () => {
      for (let i = 0; i < 20; i++) document.dispatchEvent(new w.Event("selectionchange"));
    });
    expect(reads).toBe(0);
    await act(async () => { await new Promise((r) => setTimeout(r, 160)); });
    expect(reads).toBe(1);
    await act(async () => document.dispatchEvent(new w.Event("selectionchange")));
    await act(async () => root.unmount());
    await new Promise((r) => setTimeout(r, 160));
    expect(reads).toBe(1);
  } finally {
    await act(async () => root.unmount());
    w.getSelection = original;
    host.remove();
  }
});

test("a settled prose selection shows the toolbar and clearing it hides it immediately", async () => {
  const host = document.createElement("div");
  const message = document.createElement("div");
  message.id = "msg-answer";
  message.innerHTML = '<div class="cc-msg-review"><div class="cc-content"><p>Selected prose</p></div></div>';
  document.body.append(host, message);
  const root = createRoot(host);
  const original = w.getSelection;
  const range = document.createRange();
  range.selectNodeContents(message.querySelector("p")!);
  range.getBoundingClientRect = () => ({ x: 10, y: 100, left: 10, top: 100, right: 90, bottom: 120, width: 80, height: 20, toJSON() {} });
  let selected = true;
  w.getSelection = () => ({ rangeCount: selected ? 1 : 0, isCollapsed: false, getRangeAt: () => range, toString: () => "Selected prose" }) as Selection;
  try {
    await act(async () => root.render(<SelectionQuoteToolbar conversationId="session-a" />));
    await act(async () => {
      document.dispatchEvent(new w.Event("selectionchange"));
      await new Promise((r) => setTimeout(r, 160));
    });
    expect(document.querySelector(".cc-sel-toolbar")?.textContent).toContain("Quote into reply");
    selected = false;
    await act(async () => document.dispatchEvent(new w.Event("selectionchange")));
    expect(document.querySelector(".cc-sel-toolbar")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    w.getSelection = original;
    host.remove();
    message.remove();
  }
});
