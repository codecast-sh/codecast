// The presence reporter mounted: a window keeps one client_id for the view
// log across effect re-runs (a new mutation handle, auth flipping), so its
// open row is carried on rather than left to go stale beside a new one.
// Run: cd packages/web && bun test hooks/usePresenceReporter.mount.test.tsx
import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh/tasks", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  restoreGlobals();
  closeDomWindow(dom);
});

const sent: Array<{ client_id?: string; surface?: string }> = [];
let handle = (args: any) => {
  sent.push(args);
  return Promise.resolve(null);
};
let authed = true;
const realConvexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...realConvexReact,
  useMutation: () => handle,
  useConvexAuth: () => ({ isAuthenticated: authed, isLoading: false }),
}));
const realNav = { ...(await import("next/navigation")) };
mock.module("next/navigation", () => ({ ...realNav, usePathname: () => "/tasks" }));

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { usePresenceReporter } = await import("./usePresenceReporter");

function Probe() {
  usePresenceReporter();
  return null;
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

test("an effect re-run keeps the window's client_id", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(() => root.render(<Probe />));
  await settle();
  expect(sent.length).toBe(1);
  const first = sent[0].client_id;
  expect(first).toBeTruthy();
  expect(sent[0].surface).toBe("web");

  // A new mutation handle re-runs the effect, which reports again at once.
  handle = (args: any) => {
    sent.push(args);
    return Promise.resolve(null);
  };
  await act(() => root.render(<Probe />));
  await settle();
  // Auth dropping and returning re-runs it twice more.
  authed = false;
  await act(() => root.render(<Probe />));
  authed = true;
  await act(() => root.render(<Probe />));
  await settle();
  expect(sent.length).toBe(3);
  expect(new Set(sent.map((r) => r.client_id))).toEqual(new Set([first]));
  await act(() => root.unmount());
});
