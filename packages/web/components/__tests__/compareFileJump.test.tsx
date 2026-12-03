// ct-105169: clicking a file in a compare diff froze the page for 1.7 s (22
// files). A jump to one file changes only which file the address names, so
// it must redraw that one card, not every file's diff in the page.
import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { act, useSyncExternalStore } from "react";
import { JSDOM } from "jsdom";
import * as diffModel from "../../lib/diffModel";
import { fileDiffRenders } from "../../test-helpers/pierreFileDiff";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/repo/o/r/compare/main...feature" });
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
// A wide page, so the file tree stands beside the cards (FlowDiffView folds it under 820px).
Object.defineProperty(dom.window.HTMLElement.prototype, "clientWidth", { configurable: true, get: () => 1200 });
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
(dom.window as any).ResizeObserver = TestResizeObserver;
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  DOMRect: dom.window.DOMRect,
  CSS: { escape: (s: string) => s.replace(/["\\]/g, "\\$&") },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: TestResizeObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// The page's address: the hook reads the fragment from here, and the router
// writes it, the way a real replace() moves location.hash.
const PATH = "/repo/o/r/compare/main...feature";
let hash = "";
const listeners = new Set<() => void>();
const setHash = (next: string) => { hash = next; listeners.forEach((l) => l()); };
const subscribe = (l: () => void) => { listeners.add(l); return () => listeners.delete(l); };
const router = {
  replace: (href: string) => setHash(href.includes("#") ? href.slice(href.indexOf("#")) : ""),
  push: (href: string) => router.replace(href),
  back() {}, forward() {}, refresh() {}, prefetch() {},
};
const realNav = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({ ...realNav, useRouter: () => router }));
const realFamily = { ...(await import("../repo/useRepoFamily")) };
mock.module("../repo/useRepoFamily", () => ({
  ...realFamily,
  useRepoLocation: () => {
    const h = useSyncExternalStore(subscribe, () => hash);
    return { pathname: PATH, search: "", hash: h, family: "app" as const };
  },
}));

const { createRoot } = await import("react-dom/client");
const { useRef } = await import("react");
const { useDiffAddress } = await import("../../hooks/useDiffAddress");
const { FileDiffLayout } = await import("../FileDiffLayout");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// The compare page as RepoCompareContent wires it: the address hook hands the
// flow to the layout.
const files = Array.from({ length: 22 }, (_, i) => {
  const lines = Array.from({ length: 40 }, (_, k) => `+const v${k} = ${i};`).join("\n");
  return { filename: `src/mod${String(i).padStart(2, "0")}.ts`, status: "modified", additions: 40, deletions: 0, changes: 40,
    patch: `@@ -0,0 +1,40 @@\n${lines}` };
});
function ComparePage() {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const { flow } = useDiffAddress({ diffHref: (h) => PATH + h, here: true, ready: true, rootRef, stickyTop: 0 });
  return <div ref={rootRef} data-main-scroll><FileDiffLayout files={files} flow={flow} /></div>;
}

test("jumping to one file of 22 redraws that file only, and re-diffs none", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const diffs = spyOn(diffModel, "buildDiffModel");
  try {
    await act(() => root.render(<ComparePage />));
    expect(container.querySelectorAll("[data-flow-file]").length).toBe(22);
    const target = files[11].filename;
    const entry = container.querySelector<HTMLElement>(`button[data-diff-file="${target}"]`);
    expect(entry).not.toBeNull();

    const drawsBefore = fileDiffRenders.length;
    const diffsBefore = diffs.mock.calls.length;
    await act(async () => { entry!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
    expect(hash).toContain("mod11");

    // Each test file's lines end in its own index, so a draw names its file.
    const fileOf = (r: (typeof fileDiffRenders)[number]) => /= (\d+);/.exec(r.fileDiff.additionLines?.[0] ?? "")?.[1];
    const otherDraws = fileDiffRenders.slice(drawsBefore).filter((r) => fileOf(r) !== "11");
    // The clicked file's card may redraw (it is now the target); the other 21 must not,
    // and no file's diff is computed again.
    expect({
      otherFilesRedrawn: new Set(otherDraws.map(fileOf)).size,
      rediffed: diffs.mock.calls.length - diffsBefore,
    }).toEqual({ otherFilesRedrawn: 0, rediffed: 0 });
  } finally {
    await act(() => root.unmount());
    diffs.mockRestore();
    container.remove();
  }
});
