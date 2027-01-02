// The team roster is read on a clock: every teammate's heartbeat moves it, and a window held it live. A huddle that starts
// or changes people is asked for at once, and the page that manages the members holds it live.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();

let answer: unknown;
/** Who holds the roster query, by what each hook last asked for. */
const held = new Map<object, boolean>();
const asking = () => [...held.values()].filter(Boolean).length;
const React = await import("react");
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQueries: (queries: Record<string, { query: any }>) => {
    const me = React.useRef({}).current;
    const mine = Object.entries(queries).filter(([, q]) => getFunctionName(q.query) === "teams:getTeamMembers");
    held.set(me, mine.length > 0);
    React.useEffect(() => () => { held.delete(me); }, [me]);
    return Object.fromEntries(mine.map(([k]) => [k, answer]));
  },
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { ROSTER_EVERY_MS, useSyncTeamMembers } = await import("../useSyncTeamMembers");
const { useInboxStore } = await import("../../store/inboxStore");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const TEAM = "k".repeat(32);
const people = (presence_state: string) => [{ _id: "u2", name: "Ann", presence_state }];
const seen = () => (useInboxStore.getState().teamMembers as any[]).map((m) => m.presence_state);
const room = (...ids: string[]) => [{ room_key: "channel:1", members: ids.map((user_id) => ({ user_id })) }];
let root: Root;

function Bar() { useSyncTeamMembers(TEAM); return null; }
function MembersPage() { useSyncTeamMembers(TEAM, { live: true }); return null; }
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const draw = async (ui: React.ReactNode) => { await act(async () => root.render(<>{ui}</>)); await pass(50); };

beforeEach(() => {
  jest.useFakeTimers();
  held.clear();
  useInboxStore.setState({ teamMembers: [], liveRooms: [], currentUser: { _id: "u1" } } as any);
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test("asks once per tick", async () => {
  answer = people("active");
  await draw(<Bar />);
  expect(asking()).toBe(0);
  expect(seen()).toEqual(["active"]);
  answer = people("away");
  await pass(ROSTER_EVERY_MS - 1_000);
  expect(seen()).toEqual(["active"]);
  await pass(1_000);
  await pass(50);
  expect(seen()).toEqual(["away"]);
  expect(asking()).toBe(0);
});

test("a huddle that starts or gains someone is asked for at once", async () => {
  answer = people("active");
  await draw(<Bar />);
  for (const [who, state] of [[["u2"], "idle"], [["u2", "u3"], "away"]] as const) {
    answer = people(state);
    await act(async () => { useInboxStore.setState({ liveRooms: room(...who) } as any); });
    await pass(50);
    expect(seen()).toEqual([state]);
    expect(asking()).toBe(0);
  }
});

test("the page that manages the members holds it live", async () => {
  answer = people("active");
  await draw([<Bar key="b" />, <MembersPage key="m" />]);
  expect(asking()).toBe(1);
});
