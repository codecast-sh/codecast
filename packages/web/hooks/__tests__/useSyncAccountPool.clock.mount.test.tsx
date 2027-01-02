// The inbox's banner reads the account pool on a clock: every usage reading of every pooled account moved it, and each
// window with a blocked session held it live. The settings pages, which change the pool, hold it live.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();

let answer: unknown;
/** Who holds the query, by what each hook last asked for. */
const held = new Map<object, boolean>();
const asking = () => [...held.values()].filter(Boolean).length;
const React = await import("react");
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQueries: (queries: Record<string, { query: any }>) => {
    const me = React.useRef({}).current;
    const mine = Object.entries(queries).filter(([, q]) => getFunctionName(q.query) === "accountPool:listPool");
    held.set(me, mine.length > 0);
    React.useEffect(() => () => { held.delete(me); }, [me]);
    return Object.fromEntries(mine.map(([k]) => [k, answer]));
  },
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { BANNER_POOL_EVERY_MS, useSyncAccountPool } = await import("../useSyncAccountPool");
const { AccountPoolFeeder } = await import("../../components/BlockedSessionsBanner");
const { useInboxStore } = await import("../../store/inboxStore");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const pool = (machines: number) => [{ _id: "s1", share_key: "a@x.co|t1", team_id: "t1", user_id: "u1", mine: true, email: "a@x.co", pools: [], machines, usage: null, split: [] }];
const seen = () => Object.values((useInboxStore.getState() as any).accountPool as Record<string, any>).map((r) => r.machines);
let root: Root;

function SettingsPage() { useSyncAccountPool(); return null; }
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const draw = async (ui: React.ReactNode) => { await act(async () => root.render(<>{ui}</>)); await pass(50); };

beforeEach(() => {
  jest.useFakeTimers();
  held.clear();
  useInboxStore.setState({ accountPool: {}, currentUser: { _id: "u1" } } as any);
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test("the banner asks once per tick", async () => {
  answer = pool(1);
  await draw(<AccountPoolFeeder />);
  expect(asking()).toBe(0);
  expect(seen()).toEqual([1]);
  answer = pool(2);
  await pass(BANNER_POOL_EVERY_MS - 1_000);
  expect(seen()).toEqual([1]);
  await pass(1_000);
  await pass(50);
  expect(seen()).toEqual([2]);
  expect(asking()).toBe(0);
});

test("a settings page beside it holds the pool live", async () => {
  answer = pool(1);
  await draw([<AccountPoolFeeder key="b" />, <SettingsPage key="s" />]);
  expect(asking()).toBe(1);
});
