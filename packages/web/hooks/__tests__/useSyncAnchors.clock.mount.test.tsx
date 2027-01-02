// The standing agents are read on a clock: every write to any of their sessions moved the list, and a window held it live.
// A role that is hired or renamed is asked for at once, and the open panel holds them live.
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
    const mine = Object.entries(queries).filter(([, q]) => getFunctionName(q.query) === "anchors:listAnchors");
    held.set(me, mine.length > 0);
    React.useEffect(() => () => { held.delete(me); }, [me]);
    return Object.fromEntries(mine.map(([k]) => [k, answer]));
  },
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { ANCHORS_EVERY_MS, useLiveAnchors, useSyncAnchors } = await import("../useSyncAnchors");
const { useInboxStore } = await import("../../store/inboxStore");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const agents = (agent_status: string) => [{ _id: "a1", scope_type: "team", team_id: "t1", bot_user_id: "b1", name: "Ann", status: "active", agent_status }];
const seen = () => Object.values((useInboxStore.getState() as any).anchors as Record<string, any>).map((a) => a.agent_status);
let root: Root;

function Shell() { useSyncAnchors(); return null; }
function Panel({ open }: { open: boolean }) { useLiveAnchors(open); return null; }
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const draw = async (ui: React.ReactNode) => { await act(async () => root.render(<>{ui}</>)); await pass(50); };

beforeEach(() => {
  jest.useFakeTimers();
  held.clear();
  useInboxStore.setState({ anchors: {}, viewerRoles: {}, currentUser: { _id: "u1" } } as any);
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test("asks once per tick", async () => {
  answer = agents("idle");
  await draw(<Shell />);
  expect(asking()).toBe(0);
  expect(seen()).toEqual(["idle"]);
  answer = agents("working");
  await pass(ANCHORS_EVERY_MS - 1_000);
  expect(seen()).toEqual(["idle"]);
  await pass(1_000);
  await pass(50);
  expect(seen()).toEqual(["working"]);
  expect(asking()).toBe(0);
});

test("a role that is hired or renamed is asked for at once", async () => {
  answer = agents("idle");
  await draw(<Shell />);
  for (const [name, state] of [["Lead", "working"], ["Chief", "stopped"]]) {
    answer = agents(state);
    await act(async () => { useInboxStore.setState({ viewerRoles: { r1: { _id: "r1", name, status: "active" } } } as any); });
    await pass(50);
    expect(seen()).toEqual([state]);
    expect(asking()).toBe(0);
  }
});

test("the open panel holds them live, and lets go when it closes", async () => {
  answer = agents("idle");
  await draw([<Shell key="s" />, <Panel key="p" open />]);
  expect(asking()).toBe(1);
  await draw([<Shell key="s" />, <Panel key="p" open={false} />]);
  expect(asking()).toBe(0);
});
