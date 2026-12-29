// A canvas with a script is one running document. Fullscreen once drew a second
// one, which started over and threw away what the reader did in it.
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const lifted: Element[] = [];
(dom.window.HTMLElement.prototype as any).showPopover = function (this: Element) { lifted.push(this); };
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, DOMParser: dom.window.DOMParser,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: class { observe() {} disconnect() {} },
  IntersectionObserver: class { constructor(private tell: (hits: unknown[]) => void) {} observe() { this.tell([{ isIntersecting: true }]); } disconnect() {} },
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const realAuth = await import("@convex-dev/auth/react");
mock.module("@convex-dev/auth/react", () => ({ ...realAuth, useAuthToken: () => null }));
const { createRoot } = await import("react-dom/client");
const { HtmlSnippet } = await import("../HtmlSnippet");
const { ThemeContext } = await import("../ThemeProvider");
const { keepHeight, keptHeight } = await import("../LiveCanvas");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("fullscreen and back keep the one running canvas, never moved", async () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<MemoryRouter><ThemeContext.Provider value={{ theme: "dark", visualStyle: "classic" } as any}><HtmlSnippet live code={`<div data-canvas-title="Spread"><input id="k"></div><script>1</script>`} /></ThemeContext.Provider></MemoryRouter>);
  });
  for (let i = 0; i < 100 && !host.querySelector("iframe"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  const frame = host.querySelector("iframe")!;
  const slot = frame.parentElement;
  const place = host.querySelector<HTMLElement>("[data-live-canvas]")!;
  const moves: unknown[] = [];
  const watcher = new dom.window.MutationObserver((records) => { for (const r of records) for (const n of [...r.addedNodes, ...r.removedNodes]) if (n.contains(frame)) moves.push(n); });
  watcher.observe(document, { childList: true, subtree: true });
  const say = (data: object) => act(async () => { window.dispatchEvent(new dom.window.MessageEvent("message", { data, source: frame.contentWindow as any })); });
  await say({ type: "codecast:height", height: 300 });
  expect(place.style.height).toBe("300px");

  for (const leave of ["button", "key", "canvas"]) {
    lifted.length = 0;
    await act(async () => { host.querySelector<HTMLElement>('[title="Fullscreen"]')!.click(); });
    expect(lifted).toHaveLength(1);
    expect(lifted[0]!.contains(frame)).toBe(true);
    expect(lifted[0]!.getAttribute("popover")).toBe("manual");
    // The wider layout reports its own height, and the thread keeps the inline one.
    await say({ type: "codecast:height", height: 900 });
    expect(place.style.height).toBe("300px");
    expect([...document.querySelectorAll("iframe")]).toEqual([frame]);
    if (leave === "button") await act(async () => { document.querySelector<HTMLElement>('[title="Close (Esc)"]')!.click(); });
    else if (leave === "key") await act(async () => { window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape" })); });
    else await say({ type: "codecast:escape" });
    expect(document.querySelector('[title="Close (Esc)"]')).toBeNull();
    expect(lifted[0]!.hasAttribute("popover")).toBe(false);
  }
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  watcher.disconnect();
  expect(moves).toEqual([]);
  expect(host.querySelector("iframe")).toBe(frame);
  expect(frame.parentElement).toBe(slot);
  await act(async () => { root.unmount(); });
  host.remove();
});

test("only the newest heights are remembered, never the canvases themselves", () => {
  keepHeight("first", 111);
  keepHeight("used again", 222);
  for (let i = 0; i < 199; i++) { keepHeight(`canvas ${i}`, i); keepHeight("used again", 222); }
  expect(keptHeight("first")).toBeUndefined();
  expect(keptHeight("used again")).toBe(222);
  expect(keptHeight("canvas 198")).toBe(198);
});
