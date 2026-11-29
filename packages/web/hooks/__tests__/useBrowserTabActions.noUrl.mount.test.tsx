// ct-103515: when the agent's browser has no tab the web app can name and no
// page URL is known, the open-tab pill must still offer a way into the agent's
// browser for this session. Today a 404 from /browser/focus becomes the note
// "tab is gone", and clicking it only repeats the same failing focus.
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/conversation/jx1", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const focusCalls: unknown[] = [];
const realFocus = { ...(await import("../../lib/browserFocus")) };
mock.module("../../lib/browserFocus", () => ({
  ...realFocus,
  focusBrowserTab: async (_c: unknown, target: unknown) => {
    focusCalls.push(target);
    return { ok: false, reason: "tab-gone" };
  },
  probeBrowserTab: async () => ({ ok: false, reason: "tab-gone" }),
}));
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => ({}) }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useBrowserTabActions } = await import("../useBrowserTabActions");

type Api = ReturnType<typeof useBrowserTabActions>;
let api: Api | null = null;
function Pill() {
  api = useBrowserTabActions({ tabId: null, url: null }, { sessionUuid: "sess-uuid-1" });
  return null;
}
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await act(() => r.unmount());
  focusCalls.length = 0;
});
afterAll(() => {
  restoreGlobals();
  closeDomWindow(dom);
});

test("a gone tab with no known URL offers a way into the session's browser, not a focus retry", async () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  await act(async () => root.render(<Pill />));
  await act(async () => {
    api!.focus();
    await new Promise((r) => setTimeout(r, 0));
  });
  expect(focusCalls).toHaveLength(1);
  // The dead end the person hit: a "tab is gone" note whose click calls focus() again.
  expect(api!.state).not.toEqual({ kind: "note", text: "tab is gone" });
  expect(api!.state.kind).toBe("offer");
});
