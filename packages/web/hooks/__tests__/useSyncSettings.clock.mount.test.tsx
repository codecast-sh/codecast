// The machines' accounts are read on a clock: the window's feeder asks, lets the subscription go and asks again, a
// surface that only reads holds nothing, and one that shows progress holds the query live.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();

let answer: unknown;
/** Who holds the accounts query, by what each hook last asked for. */
const held = new Map<object, boolean>();
const asking = () => [...held.values()].filter(Boolean).length;
const React = await import("react");
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQueries: (queries: Record<string, { query: any }>) => {
    const me = React.useRef({}).current;
    const mine = Object.entries(queries).filter(([, q]) => getFunctionName(q.query) === "accountSwitch:listAccountProfiles");
    held.set(me, mine.length > 0);
    React.useEffect(() => () => { held.delete(me); }, [me]);
    return Object.fromEntries(mine.map(([k]) => [k, answer]));
  },
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { CLOCKED, useLiveSettings, useSettingsData, useSyncAccountProfiles } = await import("../useSyncSettings");
const { useInboxStore } = await import("../../store/inboxStore");
const { settingsDataKey } = await import("../../lib/settingsData");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const EVERY = CLOCKED.accountProfiles!;
const machines = (...ids: string[]) => ({ devices: ids.map((device_id) => ({ device_id })) });
const stored = (user = "u1") => (useInboxStore.getState().settingsData as any)[settingsDataKey("accountProfiles", user)!]?.value?.devices.map((d: any) => d.device_id);
let root: Root;
let drawn: unknown;

function Feeder() { useSyncAccountProfiles(); return null; }
function View() { drawn = useSettingsData("accountProfiles").data?.devices.map((d: any) => d.device_id); return null; }
function Live() { useLiveSettings("accountProfiles"); return null; }
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
/** The store wakes its readers on a timer of its own. */
const WAKE = 50;
const draw = async (ui: React.ReactNode) => { await act(async () => root.render(<>{ui}</>)); await pass(WAKE); };

beforeEach(() => {
  jest.useFakeTimers();
  held.clear();
  useInboxStore.setState({ settingsData: {}, currentUser: { _id: "u1" }, syncRole: "host" } as any);
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test("the feeder asks once per tick, and a reader draws the store without asking", async () => {
  answer = machines("mac");
  await draw([<Feeder key="f" />, <View key="v" />]);
  expect(asking()).toBe(0);
  expect(drawn).toEqual(["mac"]);
  answer = machines("mac", "cloud");
  await pass(EVERY - 1_000);
  expect(drawn).toEqual(["mac"]);
  await pass(1_000);
  await pass(WAKE);
  expect(drawn).toEqual(["mac", "cloud"]);
  expect(asking()).toBe(0);
});

test("a surface showing progress holds it live, in a follower window too, and lets go when it closes", async () => {
  answer = machines("mac");
  useInboxStore.setState({ syncRole: "follower" } as any);
  await draw([<Feeder key="f" />, <View key="v" />]);
  expect(asking()).toBe(0);
  expect(drawn).toBeUndefined();
  await draw([<Feeder key="f" />, <View key="v" />, <Live key="l" />]);
  expect(asking()).toBe(1);
  expect(drawn).toEqual(["mac"]);
  answer = machines("mac", "cloud");
  await draw([<Feeder key="f" />, <View key="v" />, <Live key="l" />]);
  expect(drawn).toEqual(["mac", "cloud"]);
  await draw([<Feeder key="f" />, <View key="v" />]);
  expect(asking()).toBe(0);
});

test("another account asks at once, and never rests on the last one's answer", async () => {
  answer = machines("mac");
  await draw(<Feeder />);
  expect(asking()).toBe(0);
  answer = undefined;
  await act(async () => { useInboxStore.setState({ currentUser: { _id: "u2" } } as any); });
  expect(asking()).toBe(1);
  expect(stored("u2")).toBeUndefined();
  answer = machines("theirs");
  await draw(<Feeder />);
  expect(stored("u2")).toEqual(["theirs"]);
  expect(asking()).toBe(0);
});

test("a refusal keeps asking", async () => {
  answer = null;
  await draw(<Feeder />);
  expect(asking()).toBe(1);
});
