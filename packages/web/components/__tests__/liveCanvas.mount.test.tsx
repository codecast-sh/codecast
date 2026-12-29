// A canvas with a script is one running document. Fullscreen once drew a second
// one, which started over and threw away what the reader did in it.
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
// jsdom has no Element.moveBefore; a move that keeps the node is all the pool needs from it.
(dom.window.Element.prototype as any).moveBefore = function (this: Element, node: Node, child: Node | null) { this.insertBefore(node, child); };
// Nor does it inherit custom properties, which a browser does.
const computed = (el: Element) => {
  const style = dom.window.getComputedStyle(el);
  const own = style.getPropertyValue.bind(style);
  style.getPropertyValue = (name: string) => {
    if (!name.startsWith("--")) return own(name);
    for (let at: Element | null = el; at; at = at.parentElement) {
      const value = (at as HTMLElement).style?.getPropertyValue(name);
      if (value) return value;
    }
    return "";
  };
  return style;
};
const lifted: Element[] = [];
(dom.window.HTMLElement.prototype as any).showPopover = function (this: Element) { lifted.push(this); };
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, DOMParser: dom.window.DOMParser,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: computed,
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
const { MessageIdentity } = await import("../../lib/conversationBlockContexts");
const { MarkdownRenderer } = await import("../tools/MarkdownRenderer");
const { keepHeight, keptHeight } = await import("../../lib/canvasHeights");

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
    // Opaque, in the colours of its own place: the view under it can wear another theme.
    expect((lifted[0] as HTMLElement).style.background).toBe("var(--sol-bg)");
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

const CODE = '<input id="k"><script>1</script>';
const FENCE = "```cast-canvas\n" + CODE + "\n```";
/** Messages by id, drawn as the conversation draws them; returns each one's frames. */
async function thread(ui = { theme: "light", visualStyle: "classic" }) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  const show = async (messages: Array<[id: string | null, body: string]>, theme = ui) => {
    await act(async () => {
      root.render(<MemoryRouter><ThemeContext.Provider value={theme as any}>{messages.map(([id, body], i) => (
        <MessageIdentity.Provider key={id ?? i} value={id ? { conversationId: "c", messageId: id } : null}><section><MarkdownRenderer content={body} /></section></MessageIdentity.Provider>
      ))}</ThemeContext.Provider></MemoryRouter>);
    });
    for (let i = 0; i < 100 && [...host.querySelectorAll("[data-live-canvas]")].some((c) => !c.querySelector("iframe")); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    return [...host.querySelectorAll("section")].map((s) => [...s.querySelectorAll("iframe")]);
  };
  return { host, show, close: async () => { await act(async () => { root.unmount(); }); host.remove(); } };
}

test("a canvas left running comes back to its own block, never to a copy of it in another message or block", async () => {
  const t = await thread();
  const [[first]] = await t.show([["m1", FENCE]]);
  expect(first).toBeTruthy();
  await t.show([]);
  expect(first!.isConnected).toBe(true);
  // The same markup in another message starts for itself, and so does one no message is known for.
  const [[other]] = await t.show([["m2", FENCE]]);
  expect(other).not.toBe(first);
  const [[unknown]] = await t.show([[null, FENCE]]);
  expect(unknown).not.toBe(first);
  expect(unknown).not.toBe(other);
  await t.show([]);
  expect(unknown!.isConnected).toBe(false);
  const [[back], [backOther]] = await t.show([["m1", FENCE], ["m2", FENCE]]);
  expect(back).toBe(first);
  expect(backOther).toBe(other);
  // Two copies in one message keep their places.
  await t.show([]);
  const twice = `${FENCE}\n\nand\n\n${FENCE}`;
  const [[a, b]] = await t.show([["m3", twice]]);
  await t.show([]);
  const [again] = await t.show([["m3", twice]]);
  expect(again![0]).toBe(a);
  expect(again![1]).toBe(b);
  await t.close();
});

test("a canvas takes the colours of the theme it stands in, and a change reaches it without a new document", async () => {
  const t = await thread();
  t.host.style.setProperty("--sol-text", "#111111");
  const [[frame]] = await t.show([["m9", FENCE]]);
  expect(frame!.getAttribute("srcdoc")).toContain("--sol-text:#111111");
  const doc = frame!.getAttribute("srcdoc");
  const told: any[] = [];
  frame!.contentWindow!.postMessage = ((m: unknown) => { told.push(m); }) as any;
  t.host.style.setProperty("--sol-text", "#eeeeee");
  const [[same]] = await t.show([["m9", FENCE]], { theme: "dark", visualStyle: "minimal" });
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  expect(told.at(-1)).toMatchObject({ type: "codecast:theme", theme: "dark", tokens: { "sol-text": "#eeeeee" } });
  expect(same).toBe(frame);
  expect(same!.getAttribute("srcdoc")).toBe(doc);
  await t.close();
});
