// The threads badge reads its rows once per change of their stamp, and every minute besides; only the stamp is live.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();

let rows: any;
let stamp: any;
let live = new Set<string>();
let reads = 0;
const React = await import("react");
const convexReact = await import("convex/react");
const client = { query: () => new Promise(() => {}) };
mock.module("convex/react", () => ({
  ...convexReact,
  useConvex: () => client,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQueries: (queries: Record<string, { query: any }>) => {
    const ref = React.useRef("");
    const names = Object.values(queries).map((q) => getFunctionName(q.query));
    const now = names[0] ?? "";
    if (ref.current !== now) {
      live.delete(ref.current);
      if (now) live.add(now);
      if (now === "threads:listMineRows") reads++;
      ref.current = now;
    }
    return Object.fromEntries(Object.entries(queries).map(([k, q]) => [k, getFunctionName(q.query) === "threads:mineStamp" ? stamp : rows]));
  },
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { THREAD_ROWS_EVERY_MS, THREAD_STAMP_WAIT_MS, useThreadRowsSync } = await import("../useThreadsSync");
const { useInboxStore } = await import("../../store/inboxStore");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const list = (unread: number) => ({ entries: [{ _id: "task:t1", kind: "task", root_key: "t1", last_activity_at: 5, last_read_at: 1, updated_at: 5, unread }], has_more: false, older_unread: { entries: [], floor: 0 } });
const unread = () => (useInboxStore.getState() as any).threadInbox["task:t1"]?.unread;
let root: Root;
function Badge() { useThreadRowsSync(); return null; }
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const draw = async () => { await act(async () => root.render(<Badge />)); await pass(50); };

beforeEach(() => {
  jest.useFakeTimers();
  live = new Set();
  reads = 0;
  useInboxStore.setState({ threadInbox: {}, currentUser: { _id: "u1" }, syncRole: "host" } as any);
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test("the rows are read once, then again at once when the stamp changes, and only the stamp is held", async () => {
  stamp = "a"; rows = list(1);
  await draw();
  expect([unread(), reads, [...live]]).toEqual([1, 1, ["threads:mineStamp"]]);
  rows = list(2);
  await draw(); // something behind the rows moved, and no thread row did
  expect([unread(), reads]).toEqual([1, 1]);
  stamp = "b";
  await draw();
  expect([unread(), reads, [...live]]).toEqual([2, 2, ["threads:mineStamp"]]);
});

test("with no stamp change they are read again once a minute", async () => {
  stamp = "a"; rows = list(1);
  await draw();
  rows = list(3);
  await pass(THREAD_ROWS_EVERY_MS - 1_000);
  expect([unread(), reads]).toEqual([1, 1]);
  await pass(1_000);
  expect([unread(), reads]).toEqual([3, 2]);
});

test("a stamp that comes late, or that the server lacks, does not hold the badge back", async () => {
  stamp = undefined; rows = list(1);
  await draw();
  expect(reads).toBe(0);
  await pass(THREAD_STAMP_WAIT_MS);
  expect([unread(), reads, [...live]]).toEqual([1, 1, ["threads:mineStamp"]]);
  stamp = "a"; rows = list(2);
  await draw();
  expect(unread()).toBe(2);
  stamp = "b"; rows = list(3);
  await draw();
  expect(unread()).toBe(3);
  await act(async () => root.unmount());
  root = createRoot(dom.window.document.createElement("div"));
  stamp = new Error("no such function"); rows = list(4);
  await draw();
  expect(unread()).toBe(4);
});
