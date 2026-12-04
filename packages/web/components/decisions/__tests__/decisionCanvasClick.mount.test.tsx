import { afterAll, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// ct-105557: a decision that asks the person to pick between visual variants
// draws them in a cast-canvas as plain divs (sd-5599: three colour mockups).
// One recording shows 14 clicks over 72s on those mockups, none of which did
// anything, before the person answered. On the decision page a plain click on
// a non-interactive part of the canvas opens it larger (fullscreen); links and
// other controls inside it keep their own behaviour, and canvases in a
// conversation stay as they are.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/sd-5599" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MouseEvent: dom.window.MouseEvent,
  DOMParser: dom.window.DOMParser,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(), usePathname: () => "/decisions/sd-5599", useParams: () => ({}),
}));
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => ({ query: async () => null, mutation: async () => null }) }));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));

const { createRoot } = await import("react-dom/client");
const { DecisionBody } = await import("../DecisionSections");
const { MarkdownRenderer } = await import("../../tools/MarkdownRenderer");

// The shape of sd-5599's canvas: three mockups as plain divs, no handlers, no
// roles, no names, plus one link that must keep working.
const CANVAS = [
  "```cast-canvas",
  '<div data-canvas-title="Tre retninger mod i dag">',
  '  <div style="display:flex;gap:12px">',
  '    <div data-mockup="a" style="background:#eee;padding:12px"><div style="height:40px;background:#ccc"></div></div>',
  '    <div data-mockup="b" style="background:#cdb;padding:12px"><div style="height:40px;background:#aba"></div></div>',
  '    <div data-mockup="c" style="background:#bcd;padding:12px"><div style="height:40px;background:#9ab"></div></div>',
  "  </div>",
  '  <a data-link href="https://example.com/spec">spec</a>',
  "</div>",
  "```",
].join("\n");

const decision: any = {
  _id: "d1", short_id: "sd-5599", conversation_id: "c1", session_id: "s1",
  question: "Hvilken retning?",
  context_md: `Tre retninger:\n\n${CANVAS}`,
  options: [{ label: "A" }, { label: "B · Salvie" }, { label: "C" }],
  blocking: true, status: "pending", kind: "single", created_at: Date.now() - 60_000,
};
const detail: any = { doc: null, ladder: [] };

async function mount(ui: React.ReactNode) {
  // A failed test never reaches its unmount; start each from an empty page.
  for (const leftover of Array.from(document.body.children)) leftover.remove();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(ui));
  // HtmlSnippet debounces its input by 150ms before it sanitizes and draws.
  await act(() => new Promise((r) => setTimeout(r, 250)));
  return { container, unmount: () => { act(() => root.unmount()); container.remove(); } };
}

/** Every canvas copy on the page: shadow hosts holding the mockups. */
function canvasCopies(): ShadowRoot[] {
  return Array.from(document.querySelectorAll("*"))
    .map((el) => (el as HTMLElement).shadowRoot)
    .filter((r): r is ShadowRoot => !!r && !!r.querySelector("[data-mockup]"));
}

/** Whether something opened the canvas larger: a second copy of it, or a dialog. */
function openedLarger(): boolean {
  return canvasCopies().length > 1 || !!document.querySelector('[role="dialog"], [aria-modal="true"]');
}

async function plainClick(el: Element) {
  await act(async () => { el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, composed: true, cancelable: true, button: 0 })); });
}

test("on the decision page, clicking a visual variant in the canvas opens the canvas larger", async () => {
  const { unmount } = await mount(<DecisionBody decision={decision} detail={detail} report={false} />);
  const [root] = canvasCopies();
  expect(root).toBeDefined();
  expect(openedLarger()).toBe(false);
  // A click on the inner swatch of variant B, as the recording shows: an element with no name, role or label.
  await plainClick(root.querySelector('[data-mockup="b"] > div')!);
  expect(openedLarger()).toBe(true);
  unmount();
});

test("a link inside the decision canvas keeps its own behaviour", async () => {
  const { unmount } = await mount(<DecisionBody decision={decision} detail={detail} report={false} />);
  const [root] = canvasCopies();
  await plainClick(root.querySelector("[data-link]")!);
  expect(openedLarger()).toBe(false);
  unmount();
});

test("a canvas in a conversation message still ignores a plain click", async () => {
  const { unmount } = await mount(<MarkdownRenderer content={decision.context_md} />);
  const [root] = canvasCopies();
  expect(root).toBeDefined();
  await plainClick(root.querySelector('[data-mockup="b"] > div')!);
  expect(openedLarger()).toBe(false);
  unmount();
});

test("the detector sees the fullscreen view the header button opens", async () => {
  const { unmount } = await mount(<DecisionBody decision={decision} detail={detail} report={false} />);
  await plainClick(document.querySelector('button[title="Fullscreen"]')!);
  expect(openedLarger()).toBe(true);
  unmount();
});
