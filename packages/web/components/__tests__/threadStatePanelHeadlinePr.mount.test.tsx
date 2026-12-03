// A headline that names a pull request ("PR #22985 open: …") leads to that
// pull request. Before, the whole headline was the panel's fold toggle, so a
// click on the PR it names folded the panel instead (ct-105170, rp-34709: the
// person clicked the headline twice before finding the separate PR pill).
import { replaceGlobals } from "../../test-helpers/globals";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  NodeFilter: dom.window.NodeFilter,
  MutationObserver: dom.window.MutationObserver,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  MouseEvent: dom.window.MouseEvent,
  DocumentFragment: dom.window.DocumentFragment,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null }),
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;
const { MemoryRouter } = await import("react-router");
const { ThreadStatePanelView } = await import("../ThreadStatePanel");

const NOW = Date.now();
const HEADLINE = "PR #22985 open: ALBs move to the PQ TLS policy";

beforeEach(() => { document.body.innerHTML = ""; });

/** The element in the headline that holds the PR number it names. */
function headlinePrRef(host: HTMLElement): HTMLElement {
  // The deepest element holding the headline's tail, then up until it also
  // holds the number: the headline itself, however the fix splits it.
  const all = Array.from(host.querySelectorAll<HTMLElement>("*")).filter((el) => el.textContent?.includes("ALBs move to the PQ TLS policy"));
  let el: HTMLElement | null = all[all.length - 1] ?? null;
  while (el && !el.textContent?.includes("22985")) el = el.parentElement;
  if (!el) throw new Error("headline not rendered");
  const walker = document.createTreeWalker(el, dom.window.NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.textContent?.includes("22985")) return n.parentElement as HTMLElement;
  }
  throw new Error("headline holds no PR number");
}

test("clicking the PR a headline names opens it, not the panel's fold", async () => {
  const onToggle = mock(() => {});
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <MemoryRouter>
    <ThreadStatePanelView
      conversationId="c1"
      threadState={`${HEADLINE}\nNext: wait for review`}
      threadStateAt={NOW - 60_000}
      threadStateMsgCount={10}
      threadStateStatus="working"
      messageCount={10}
      now={NOW}
      collapsed={false}
      prStatus={{ pr_id: "pr1" as any, repository: "acme/infra", number: 22985, state: "open", at: NOW - 60_000 } as any}
      onToggle={onToggle}
    />
    </MemoryRouter>,
  ));

  const ref = headlinePrRef(host);
  // The number in the headline is a way to the PR: a link to it…
  const link = ref.closest("a");
  expect(link, "the PR number in the headline is not a link").not.toBeNull();
  expect(link!.getAttribute("href") ?? "").toContain("22985");
  // …and pressing it does not fold the panel.
  await act(async () => { ref.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); });
  expect(onToggle).not.toHaveBeenCalled();

  await act(async () => root.unmount());
});
