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
const reopenCalls: unknown[] = [];
const realFocus = { ...(await import("../../lib/browserFocus")) };
mock.module("../../lib/browserFocus", () => ({
  ...realFocus,
  focusBrowserTab: async (_c: unknown, target: unknown) => {
    focusCalls.push(target);
    return { ok: false, reason: "tab-gone" };
  },
  probeBrowserTab: async () => ({ ok: false, reason: "tab-gone" }),
  reopenBrowserTab: async (_c: unknown, page: unknown) => {
    reopenCalls.push(page);
    return { ok: true, tabId: "AB12CD34" };
  },
}));
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => ({}) }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useBrowserTabActions, typedPageUrl } = await import("../useBrowserTabActions");

type Api = ReturnType<typeof useBrowserTabActions>;
let api: Api | null = null;
let reopened: string[] = [];
function Pill({ session = { sessionUuid: "sess-uuid-1" }, tabId = null }: { session?: { sessionUuid?: string }; tabId?: string | null }) {
  api = useBrowserTabActions({ tabId, url: null }, session, (id) => reopened.push(id));
  return null;
}
async function mount(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(el));
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
const roots: ReturnType<typeof createRoot>[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await act(() => r.unmount());
  focusCalls.length = 0;
  reopenCalls.length = 0;
  reopened = [];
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

test("the offer asks for an address and opens it as the session, without focusing again", async () => {
  await mount(<Pill />);
  await act(async () => api!.focus());
  await settle();
  expect(api!.state).toEqual({ kind: "offer", reason: "tab-gone", needsUrl: true });
  await act(async () => api!.reopen("https://squarespace.com/login"));
  await settle();
  expect(focusCalls).toHaveLength(1);
  expect(reopenCalls).toEqual([{ url: "https://squarespace.com/login", sessionUuid: "sess-uuid-1" }]);
  expect(reopened).toEqual(["AB12CD34"]);
  expect(api!.state).toEqual({ kind: "idle" });
  expect(api!.tabId).toBe("AB12CD34");
});

test("with no session to open in, the pill says so and never re-sends the same focus", async () => {
  await mount(<Pill session={{}} tabId="4A2CDC7E" />);
  await act(async () => api!.focus());
  await settle();
  expect(api!.state).toEqual({ kind: "note", text: "tab is gone · no session to reopen in", final: true });
  await act(async () => api!.focus());
  await settle();
  expect(focusCalls).toHaveLength(1);
});

test("with no tab and no session the click says why instead of doing nothing", async () => {
  await mount(<Pill session={{}} />);
  await act(async () => api!.focus());
  expect(focusCalls).toHaveLength(0);
  expect(api!.state).toEqual({ kind: "note", text: "no session to open a tab in", final: true });
});

test("a typed address becomes an http(s) url, and nothing else is accepted", () => {
  expect(typedPageUrl("squarespace.com")).toBe("https://squarespace.com/");
  expect(typedPageUrl(" http://localhost:3000/a ")).toBe("http://localhost:3000/a");
  expect(typedPageUrl("localhost:3000")).toBe("https://localhost:3000/");
  expect(typedPageUrl("javascript:alert(1)")).toBeNull();
  expect(typedPageUrl("file:///etc/passwd")).toBeNull();
  expect(typedPageUrl("two words")).toBeNull();
  expect(typedPageUrl("")).toBeNull();
});
