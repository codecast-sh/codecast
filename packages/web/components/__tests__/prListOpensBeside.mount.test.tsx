// ct-108765: a pull request picked from a session card's "+N" list opens
// beside the conversation, not in its place. A quick look must not cost
// leaving the conversation and finding the way back through the sidebar.
// Run: bun test --timeout 120000 components/__tests__/prListOpensBeside.mount.test.tsx
import { test, expect, beforeAll, afterAll, mock } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let mod: typeof import("../PrStatusChip");
let dom: { window: any };
const besideCalls: string[] = [];

beforeAll(async () => {
  await import("fake-indexeddb/auto");
  const { JSDOM } = await import("jsdom");
  dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://local.codecast.sh/inbox", pretendToBeVisual: true });
  for (const key of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "HTMLButtonElement", "HTMLAnchorElement", "Element", "Node", "Event", "CustomEvent", "UIEvent", "FocusEvent", "PointerEvent", "MouseEvent", "KeyboardEvent", "NodeFilter", "HTMLDivElement", "HTMLInputElement", "SVGElement", "ShadowRoot", "DocumentFragment", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "DOMRect"]) {
    const v = dom.window[key];
    if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
  }
  (globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
  (globalThis as any).PointerEvent ??= (globalThis as any).MouseEvent;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  const h = React.createElement;
  const realStage = { ...(await import("../../lib/stage")) };
  mock.module("../../lib/stage", () => ({
    ...realStage,
    canOpenBeside: () => true,
    openBeside: (path: string) => { besideCalls.push(path); return true; },
  }));
  mock.module("../../hooks/useDeployReach", () => ({ useDeployReach: () => null }));
  mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => h("a", { href, ...rest }, children) }));
  ({ createRoot } = await import("react-dom/client"));
  mod = await import("../PrStatusChip");
}, 120_000);

afterAll(() => closeDomWindow(dom));

const pr = (n: number) => ({ id: `pr${n}`, repository: "codecast-sh/codecast", number: n, state: "open", ci: "success", tier: "committed", title: `PR ${n}` }) as const;

test("picking a pull request from a session card's list opens it beside the conversation", () => {
  const h = React.createElement;
  const root = createRoot(document.getElementById("root")!);
  try {
  React.act(() => root.render(h(mod.LinkedPrChips, { prs: [pr(25979), pr(2), pr(3)], max: 1 })));
  const more = document.querySelector("[data-linked-prs-more]") as HTMLElement;
  expect(more).toBeTruthy();
  React.act(() => {
    more.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 } as any));
    more.dispatchEvent(new MouseEvent("click", { bubbles: true, button: 0 }));
  });
  const row = Array.from(document.querySelectorAll("[data-linked-prs-list] a")).find((a) => a.textContent?.includes("PR 25979")) as HTMLAnchorElement;
  expect(row).toBeTruthy();
  const ev = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
  React.act(() => { row.dispatchEvent(ev); });
  // The conversation stays: the page opens in a pane beside it, and the
  // link's own navigation (which replaces the main pane) does not happen.
  expect(besideCalls).toEqual(["/pr/codecast-sh/codecast/25979"]);
  expect(ev.defaultPrevented).toBe(true);
  } finally {
    React.act(() => root.unmount());
  }
});
