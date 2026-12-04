// The rail's read of the recent folders (useRecentProjectsOnce): one query a
// window and no subscription, since the rail is up for as long as the window
// is and the feed re-runs a 500-conversation scan on every conversation write.
// Run: bun test hooks/__tests__/useRecentProjectsOnce.mount.test.tsx
import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});

// A client that counts one-shot reads and answers them when the test says;
// any subscription is counted too, and there must be none.
let queries = 0;
let subscriptions = 0;
let authed = true;
let answer: () => Promise<unknown[]> = async () => [];
const convex = { ...(await import("convex/react")) };
const client = { query: () => { queries++; return answer(); } };
mock.module("convex/react", () => ({
  ...convex,
  useConvex: () => client,
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: authed }),
  useQuery: () => { subscriptions++; return undefined; },
  useQueries: () => { subscriptions++; return {}; },
}));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { useRecentProjectsOnce, _resetRecentProjectsOnceForTests } = await import("../useRecentProjectsFeed");

const CACHED = [{ path: "/u/a/code/codecast", count: 3, lastActive: 1, team_id: "tCC" }];
const FRESH = [{ path: "/u/a/GitHub/littlebird", count: 9, lastActive: 2, team_id: "tLB" }];

function Rail({ enabled }: { enabled: boolean }) {
  useRecentProjectsOnce(enabled);
  return null;
}

const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot> | null = null;
async function mount(enabled: boolean) {
  root = createRoot(host);
  await act(() => root!.render(<Rail enabled={enabled} />));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function unmount() {
  if (root) await act(() => root!.unmount());
  root = null;
}
function reset() {
  queries = 0; subscriptions = 0; authed = true;
  answer = async () => [];
  _resetRecentProjectsOnceForTests();
  useInboxStore.setState({ recentProjects: CACHED as any });
}

afterEach(unmount);
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("one read a window, written to the store, with no subscription and none on a remount", async () => {
  reset();
  answer = async () => FRESH;
  await mount(true);
  expect(queries).toBe(1);
  expect(useInboxStore.getState().recentProjects as unknown).toEqual(FRESH);
  await unmount();
  await mount(true);
  await act(() => root!.render(<Rail enabled />));
  expect(queries).toBe(1);
  expect(subscriptions).toBe(0);
});

test("nothing is asked while it is off, or before the server knows the caller", async () => {
  reset();
  await mount(false);
  expect(queries).toBe(0);
  await unmount();
  authed = false;
  await mount(true);
  expect(queries).toBe(0);
  // The server confirms the caller: the read goes out then.
  authed = true;
  await act(() => root!.render(<Rail enabled />));
  expect(queries).toBe(1);
});

test("an empty answer keeps the cached list; a failed read may be asked again", async () => {
  reset();
  await mount(true);
  expect(queries).toBe(1);
  expect(useInboxStore.getState().recentProjects as unknown).toEqual(CACHED);
  await unmount();

  reset();
  answer = () => Promise.reject(new Error("offline"));
  await mount(true);
  expect(useInboxStore.getState().recentProjects as unknown).toEqual(CACHED);
  await unmount();
  answer = async () => FRESH;
  await mount(true);
  expect(queries).toBe(2);
  expect(useInboxStore.getState().recentProjects as unknown).toEqual(FRESH);
});
