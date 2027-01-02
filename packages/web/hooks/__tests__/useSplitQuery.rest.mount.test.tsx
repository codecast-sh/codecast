// The inbox list lets go of its subscription while changes come close together, and stays live when they do not.
import type { Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { makeFunctionReference } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();

let asking = false;
let answer: unknown;
const React = await import("react");
const convexReact = await import("convex/react");
const client = { query: () => new Promise(() => {}) };
mock.module("convex/react", () => ({
  ...convexReact,
  useConvex: () => client,
  useQueries: (queries: Record<string, unknown>) => {
    const [, redraw] = React.useState(0);
    React.useEffect(() => { push = () => redraw((n) => n + 1); }, []);
    asking = "value" in queries;
    return asking ? { value: answer } : {};
  },
}));
let push = () => {};

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { splitRows } = await import("@codecast/shared/contracts/inboxSplit");
const { useSplitQueryNoThrow } = await import("../useSplitQuery");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const QUERY = makeFunctionReference<"query">("conversations:listInboxSessions");
const ARGS = { show_all: false };
const REST = 5_000;
const list = (title: string) => {
  const rows: [string, any][] = [["a", { _id: "a", title }]];
  const { ids, hot, cold_hash } = splitRows(rows, Date.now(), undefined, new Set(["a"]));
  return { split: true, ids, hot: hot.map(([, r]: any) => r), cold_hash, hidden_count: 0, truncated: [] };
};
let root: Root;
let shown: any;
let deliveries = 0;
function Inbox({ on = true, rest = REST }) {
  const { data } = useSplitQueryNoThrow(QUERY, on ? ARGS : "skip", "list", { rest });
  if (data !== shown) deliveries++;
  shown = data;
  return null;
}
const title = () => shown?.sessions[0].title;
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
const draw = (ui: React.ReactNode) => act(async () => root.render(<>{ui}</>));
const arrive = (t: string) => act(async () => { answer = list(t); push(); });

beforeEach(async () => {
  jest.useFakeTimers();
  shown = undefined;
  deliveries = 0;
  answer = list("one");
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test("a change after a quiet spell arrives at once and the list stays live", async () => {
  await draw(<Inbox />);
  expect([title(), asking]).toEqual(["one", true]);
  await pass(60_000);
  await arrive("two");
  expect([title(), asking]).toEqual(["two", true]);
});

test("changes close together: it shows each answer, rests, and asks once per rest", async () => {
  await draw(<Inbox />);
  await pass(1_000);
  await arrive("two");
  expect([title(), asking]).toEqual(["two", false]);
  await arrive("three"); // the server moved on while nobody asked
  expect(title()).toBe("two");
  await pass(REST - 1);
  expect([title(), asking]).toEqual(["two", false]);
  await pass(1);
  expect([title(), asking]).toEqual(["three", false]);
});

test("an answer that is slow to come after a rest rests again when it differs", async () => {
  await draw(<Inbox />);
  await pass(1_000);
  await arrive("two");
  answer = undefined;
  await pass(REST);
  expect([title(), asking]).toEqual(["two", true]);
  await pass(3 * REST);
  await arrive("three");
  expect([title(), asking]).toEqual(["three", false]);
});

test("a short rest still starts when answers come a few seconds apart", async () => {
  await draw(<Inbox rest={1_000} />);
  await pass(3_000);
  await arrive("two");
  expect([title(), asking]).toEqual(["two", false]);
});

test("a rest that missed nothing ends live, and hands nothing on again", async () => {
  await draw(<Inbox />);
  await pass(1_000);
  await arrive("two");
  const before = deliveries;
  answer = list("two");
  await pass(REST);
  expect([title(), asking, deliveries]).toEqual(["two", true, before]);
  await pass(60_000);
  expect(asking).toBe(true);
});

test("a window that stops feeding the list and starts again never hands on the old answer", async () => {
  await draw(<Inbox />);
  await pass(1_000);
  await arrive("two");
  await draw(<Inbox on={false} />);
  expect(shown).toBeUndefined();
  answer = undefined;
  await draw(<Inbox />);
  expect([shown, asking]).toEqual([undefined, true]);
  await arrive("three");
  expect(title()).toBe("three");
});

test("without a rest it stays live through every change", async () => {
  await draw(<Inbox rest={0} />);
  for (const t of ["two", "three", "four"]) {
    await pass(200);
    await arrive(t);
    expect([title(), asking]).toEqual([t, true]);
  }
});
