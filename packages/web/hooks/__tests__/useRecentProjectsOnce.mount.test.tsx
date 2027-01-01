// The rail's read of the recent folders (useRecentProjectsOnce): one query for
// each signed-in account and floor epoch and no subscription, since the rail
// is up for as long as the window is and the feed re-runs a 500-conversation
// scan on every conversation write.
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
/** What a subscription answers; a caller the server does not know gets an empty list. */
let live: unknown;
const convex = { ...(await import("convex/react")) };
const client = { query: () => { queries++; return answer(); } };
mock.module("convex/react", () => ({
  ...convex,
  useConvex: () => client,
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: authed }),
  useQuery: () => { subscriptions++; return undefined; },
  useQueries: (asked: Record<string, unknown>) => {
    subscriptions += Object.keys(asked).length;
    return Object.fromEntries(Object.keys(asked).map((k) => [k, authed ? live : []]));
  },
}));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { resetBootstrapFloors } = await import("../useBootstrapCollection");
const { useRecentProjectsFeed, useRecentProjectsOnce } = await import("../useRecentProjectsFeed");

const CACHED = [{ path: "/u/a/code/codecast", count: 3, lastActive: 1, team_id: "tCC" }];
const FRESH = [{ path: "/u/a/GitHub/meadowlark", count: 9, lastActive: 2, team_id: "tML" }];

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
  resetBootstrapFloors();
  useInboxStore.setState({ recentProjects: CACHED as any, currentUser: { _id: "userA" } as any });
}

afterEach(unmount);
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

test("one read for the account, written to the store, with no subscription and none on a remount", async () => {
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

test("nothing is asked while it is off, with nobody signed in, or before the server knows the caller", async () => {
  reset();
  await mount(false);
  expect(queries).toBe(0);
  await unmount();
  useInboxStore.setState({ currentUser: null as any });
  await mount(true);
  expect(queries).toBe(0);
  await unmount();
  useInboxStore.setState({ currentUser: { _id: "userA" } as any });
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

test("the next account in the same window is read for itself, and the first one's late answer is dropped", async () => {
  reset();
  let landA!: (rows: unknown[]) => void;
  answer = () => new Promise<unknown[]>((resolve) => { landA = resolve; });
  await mount(true);
  expect(queries).toBe(1);

  // The account changes while A's read is in flight: the store is cleared for
  // B and the floor epoch moves (clearProtectedInboxMemory).
  const B_CACHED = [{ path: "/u/b/work/api", count: 1, lastActive: 1, team_id: "tB" }];
  const B_FRESH = [{ path: "/u/b/work/web", count: 4, lastActive: 5, team_id: "tB" }];
  answer = async () => B_FRESH;
  await act(() => useInboxStore.setState((s) => ({
    currentUser: { _id: "userB" } as any,
    recentProjects: B_CACHED as any,
    syncLogFloorEpoch: s.syncLogFloorEpoch + 1,
  })));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(queries).toBe(2);
  expect(useInboxStore.getState().recentProjects as unknown).toEqual(B_FRESH);

  await act(async () => { landA(FRESH); await new Promise((r) => setTimeout(r, 0)); });
  expect(useInboxStore.getState().recentProjects as unknown).toEqual(B_FRESH);
  expect(subscriptions).toBe(0);
});

// A picker asks when it opens and lets go: held live, the scan re-ran on every message of the viewer's sessions.
test("the picker's feed asks once it shows and the server knows the caller, then holds no subscription until it shows again", async () => {
  reset();
  let fresh: unknown;
  function Picker({ active }: { active: boolean }) { fresh = useRecentProjectsFeed(active); return null; }
  const draw = (active: boolean) => act(async () => root!.render(<Picker active={active} />));
  root = createRoot(host);
  live = FRESH;
  authed = false;
  await draw(true);
  expect(subscriptions).toBe(0);
  expect(useInboxStore.getState().recentProjects as unknown).toEqual(CACHED);
  authed = true;
  await draw(true);
  expect(fresh).toEqual(FRESH);
  expect(useInboxStore.getState().recentProjects as unknown).toEqual(FRESH);
  subscriptions = 0;
  live = CACHED;
  await draw(true);
  expect(subscriptions).toBe(0);
  expect(fresh).toEqual(FRESH);
  await draw(false);
  expect(subscriptions).toBe(0);
  await draw(true);
  expect(subscriptions).toBeGreaterThan(0);
  expect(fresh).toEqual(CACHED);
});
