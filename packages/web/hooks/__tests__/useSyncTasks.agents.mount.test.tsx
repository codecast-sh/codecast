// Which agent works each task is read on a clock: every 20 s while no task page is open, every 5 s on one.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();

let answer: unknown;
/** Who holds the working agents' query, by what each hook last asked for. */
const held = new Map<object, boolean>();
const asking = () => [...held.values()].filter(Boolean).length;
const React = await import("react");
const convexReact = await import("convex/react");
const client = { query: () => new Promise(() => {}) };
mock.module("convex/react", () => ({
  ...convexReact,
  useConvex: () => client,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQueries: (queries: Record<string, { query: any }>) => {
    const me = React.useRef({}).current;
    const mine = Object.entries(queries).filter(([, q]) => getFunctionName(q.query) === "tasks:webActiveSessions");
    held.set(me, mine.length > 0);
    React.useEffect(() => () => { held.delete(me); }, [me]);
    return Object.fromEntries(mine.map(([k]) => [k, answer]));
  },
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { ACTIVE_AGENTS_EVERY_MS, TASK_PAGE_AGENTS_EVERY_MS, useSyncTasksWithArgs } = await import("../useSyncTasks");
const { useInboxStore } = await import("../../store/inboxStore");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const working = (...tasks: string[]) => Object.fromEntries(tasks.map((id) => [id, { _id: `c-${id}`, session_id: `s-${id}`, agent_status: "working" }]));
const stored = () => Object.keys(useInboxStore.getState().taskActiveSessions);
const ARGS = { workspace: "personal" } as any;
let root: Root;

function Background() { useSyncTasksWithArgs(ARGS, { activeEvery: ACTIVE_AGENTS_EVERY_MS }); return null; }
function TaskPage() { useSyncTasksWithArgs(ARGS); return null; }
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const draw = async (ui: React.ReactNode) => { await act(async () => root.render(<>{ui}</>)); await pass(50); };

beforeEach(() => {
  jest.useFakeTimers();
  held.clear();
  useInboxStore.setState({ taskActiveSessions: {}, currentUser: { _id: "u1" }, syncRole: "host" } as any);
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test("away from the task pages it asks once per tick, and an agent that stopped leaves at the next one", async () => {
  answer = working("t1", "t2");
  await draw(<Background />);
  expect(asking()).toBe(0);
  expect(stored()).toEqual(["t1", "t2"]);
  answer = working("t2");
  await pass(ACTIVE_AGENTS_EVERY_MS - 1_000);
  expect(stored()).toEqual(["t1", "t2"]);
  await pass(1_000);
  expect(stored()).toEqual(["t2"]);
  expect(asking()).toBe(0);
});

test("a page that draws tasks reads it on the shorter clock", async () => {
  answer = working("t1");
  await draw(<TaskPage />);
  expect(asking()).toBe(0);
  answer = working("t1", "t2");
  await pass(TASK_PAGE_AGENTS_EVERY_MS - 1_000);
  expect(stored()).toEqual(["t1"]);
  await pass(1_000);
  expect(stored()).toEqual(["t1", "t2"]);
  expect(asking()).toBe(0);
});
