import type { Root } from "react-dom/client";
import { afterAll, afterEach, expect, test } from "bun:test";
import { act, useRef } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// A tap on a message shows its action row on a screen with no hover: one row
// at a time, never for a tap that does something else, and not at all with a
// mouse or while a share selection runs.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
let noHover = true;
const listeners = new Set<() => void>();
const matchMedia = (query: string) => ({
  get matches() { return query === "(hover: none)" ? noHover : !noHover; },
  addEventListener: (_: string, fn: () => void) => { listeners.add(fn); },
  removeEventListener: (_: string, fn: () => void) => { listeners.delete(fn); },
});
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, matchMedia, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { useTapMessageActions, TAP_OPEN_ATTR } = await import("../useTapMessageActions");

function Transcript({ enabled = true }: { enabled?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useTapMessageActions(ref, enabled);
  return (
    <div>
      <div ref={ref} data-testid="feed">
        <div data-cc-message="user" id="msg-a">
          <div data-cc-tap-actions><button id="copy">copy</button></div>
          <p id="a-text">plain text of a</p>
          <a id="a-link" href="#x">link</a>
          <button id="a-button">press</button>
          <input id="a-input" />
          <img id="a-img" alt="" />
          <details><summary id="a-summary">fold</summary>body</details>
          <div id="a-fold" aria-expanded="false">row</div>
          <div id="a-pointer" style={{ cursor: "pointer" }}><span id="a-pointer-child">opens something</span></div>
          <div data-cc-no-tap id="a-optout">opt out</div>
        </div>
        <div data-cc-message="assistant" id="msg-b"><p id="b-text">plain text of b</p></div>
        <p id="between">between messages</p>
      </div>
      <p id="outside">outside the transcript</p>
      <div data-cc-message="user" id="msg-other"><p id="other-text">a message in another transcript</p></div>
    </div>
  );
}

let root: Root | null = null;
const box = document.createElement("div");
document.body.appendChild(box);
afterEach(async () => { if (root) await act(() => root!.unmount()); root = null; box.textContent = ""; noHover = true; });
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

async function mount(enabled = true) {
  root = createRoot(box);
  await act(() => root!.render(<Transcript enabled={enabled} />));
}
const tap = async (id: string) => { await act(() => { document.getElementById(id)!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); }); };
const openIds = () => [...document.querySelectorAll(`[${TAP_OPEN_ATTR}]`)].map((el) => el.id);

test("a tap on a message shows its row, a tap on another moves it, the same one or elsewhere hides it", async () => {
  await mount();
  expect(openIds()).toEqual([]);
  await tap("a-text");
  expect(openIds()).toEqual(["msg-a"]);
  await tap("b-text");
  expect(openIds()).toEqual(["msg-b"]);
  await tap("b-text");
  expect(openIds()).toEqual([]);
  await tap("a-text");
  await tap("between");
  expect(openIds()).toEqual([]);
  await tap("a-text");
  await tap("outside");
  expect(openIds()).toEqual([]);
});

test("a message in another transcript is not this one's to open, and a tap there hides this one's row", async () => {
  await mount();
  await tap("a-text");
  await tap("other-text");
  expect(openIds()).toEqual([]);
});

test("a tap that does something else never moves the row", async () => {
  await mount();
  await tap("a-text");
  for (const id of ["a-link", "a-button", "a-input", "a-img", "a-summary", "a-fold", "a-pointer-child", "a-optout", "copy"]) {
    await tap(id);
    expect(openIds(), id).toEqual(["msg-a"]);
  }
  await tap("b-text");
  await tap("a-link");
  expect(openIds()).toEqual(["msg-b"]);
  await tap("a-pointer-child");
  expect(openIds()).toEqual(["msg-b"]);
});

test("a tap that ends a text selection leaves the row alone", async () => {
  await mount();
  await tap("a-text");
  const range = document.createRange();
  range.selectNodeContents(document.getElementById("b-text")!);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  await tap("b-text");
  expect(openIds()).toEqual(["msg-a"]);
  selection.removeAllRanges();
  await tap("b-text");
  expect(openIds()).toEqual(["msg-b"]);
});

test("a tap another handler already took is not a toggle", async () => {
  await mount();
  document.getElementById("b-text")!.addEventListener("click", (e) => e.preventDefault());
  await tap("b-text");
  expect(openIds()).toEqual([]);
});

test("share selection keeps its own taps and drops the open row", async () => {
  await mount();
  await tap("a-text");
  await act(() => root!.render(<Transcript enabled={false} />));
  expect(openIds()).toEqual([]);
  await tap("b-text");
  expect(openIds()).toEqual([]);
  await act(() => root!.render(<Transcript enabled />));
  await tap("b-text");
  expect(openIds()).toEqual(["msg-b"]);
});

test("with hover nothing is added or changed", async () => {
  noHover = false;
  await mount();
  await tap("a-text");
  expect(openIds()).toEqual([]);
  expect(listeners.size).toBe(1);
});

test("a device that gains or loses hover follows the query, and unmounting takes the row down", async () => {
  noHover = false;
  await mount();
  await tap("a-text");
  expect(openIds()).toEqual([]);
  noHover = true;
  await act(() => { for (const fn of [...listeners]) fn(); });
  await tap("a-text");
  expect(openIds()).toEqual(["msg-a"]);
  noHover = false;
  await act(() => { for (const fn of [...listeners]) fn(); });
  expect(openIds()).toEqual([]);
  noHover = true;
  await act(() => { for (const fn of [...listeners]) fn(); });
  await tap("a-text");
  await act(() => root!.unmount());
  root = null;
  expect(listeners.size).toBe(0);
  box.textContent = "";
});

test("a row that unmounts and comes back is closed, and the next tap opens the new one", async () => {
  await mount();
  await tap("a-text");
  const gone = document.getElementById("msg-b")!;
  await tap("b-text");
  gone.remove();
  const again = gone.cloneNode(true) as HTMLElement;
  again.removeAttribute(TAP_OPEN_ATTR);
  document.querySelector("[data-testid=feed]")!.insertBefore(again, document.getElementById("between"));
  expect(openIds()).toEqual([]);
  await tap("b-text");
  expect(openIds()).toEqual(["msg-b"]);
});
