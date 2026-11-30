import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
// Imported before the DOM globals exist, so the store skips its browser-only
// cache hydration (IndexedDB), which JSDOM can't serve.
import { useInboxStore } from "../../store/inboxStore";

// ct-103979: browsing the sessions in a folder took a trip through the Activity
// page for every session. With a conversation open, clicking a folder in the
// rail must keep the person in that conversation (the folder's sessions are
// listed beside it), not navigate to /team/activity?dir=….

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/conversation/s1" });
const w = dom.window as any;
const restoreGlobals = replaceGlobals({
  window: w,
  document: w.document,
  navigator: w.navigator,
  localStorage: w.localStorage,
  HTMLElement: w.HTMLElement,
  HTMLButtonElement: w.HTMLButtonElement,
  HTMLInputElement: w.HTMLInputElement,
  Element: w.Element,
  Node: w.Node,
  Event: w.Event,
  CustomEvent: w.CustomEvent,
  MouseEvent: w.MouseEvent,
  PointerEvent: w.PointerEvent ?? w.MouseEvent,
  KeyboardEvent: w.KeyboardEvent,
  FocusEvent: w.FocusEvent,
  MutationObserver: w.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  matchMedia: w.matchMedia ?? (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })),
  DOMRect: w.DOMRect,
  requestAnimationFrame: w.requestAnimationFrame,
  cancelAnimationFrame: w.cancelAnimationFrame,
  getComputedStyle: w.getComputedStyle,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const convexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => undefined, mutation: async () => undefined, watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined }) }),
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
}));
const noThrow = { ...(await import("../../hooks/useQueryNoThrow")) };
mock.module("../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));
const convexSync = { ...(await import("../../hooks/useConvexSync")) };
mock.module("../../hooks/useConvexSync", () => ({ ...convexSync, useConvexSync: () => {} }));

const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Routes, Route, useLocation } = await import("react-router");
const { Sidebar } = await import("../Sidebar");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const ME = "user_me";
const now = Date.now();
const session = (id: string, title: string, path: string, ago: number) => ({
  _id: id, user_id: ME, title, project_path: path, git_root: path, updated_at: now - ago,
  started_at: now - ago - 1000, message_count: 5, status: "active", agent_type: "claude_code",
});

test("a folder click with a conversation open stays in the conversation", async () => {
  useInboxStore.setState({
    currentUser: { _id: ME, name: "Me" } as any,
    sessions: {
      s1: session("s1", "First", "/code/codecast", 1_000),
      s2: session("s2", "Second", "/code/codecast", 2_000),
      s3: session("s3", "Third", "/code/infra", 3_000),
    } as any,
  } as any);

  let location = "";
  function Where() {
    const loc = useLocation();
    location = loc.pathname + loc.search;
    return null;
  }
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <MemoryRouter initialEntries={["/conversation/s1"]}>
        <Where />
        <Routes>
          <Route path="*" element={<Sidebar />} />
        </Routes>
      </MemoryRouter>,
    );
  });

  const folder = host.querySelector<HTMLButtonElement>('button[title="/code/codecast"]');
  expect(folder).not.toBeNull();
  expect(location).toBe("/conversation/s1");

  await act(async () => {
    folder!.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  });

  // The miss: the click navigates to /team/activity?filter=my&dir=/code/codecast,
  // leaving the open conversation behind.
  expect(location.startsWith("/team/activity")).toBe(false);
  expect(location.startsWith("/conversation/s1")).toBe(true);

  // The folder's sessions are listed beside it: the session rail opens,
  // filtered to the folder, and the rail marks the folder.
  const { isSessionRailOpen } = await import("../../store/workspace");
  expect(useInboxStore.getState().activeProjectFilter).toBe("codecast");
  expect(useInboxStore.getState().activeProjectPath).toBe("/code/codecast");
  expect(isSessionRailOpen(useInboxStore.getState().workspace as any)).toBe(true);
  expect(folder!.className).toContain("border-sol-cyan");

  // Clicking the folder again clears the filter, still in the conversation.
  await act(async () => {
    folder!.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  });
  expect(useInboxStore.getState().activeProjectFilter).toBeNull();
  expect(location.startsWith("/conversation/s1")).toBe(true);
  expect(folder!.className).not.toContain("border-sol-cyan");

  await act(async () => root.unmount());
  host.remove();
});
