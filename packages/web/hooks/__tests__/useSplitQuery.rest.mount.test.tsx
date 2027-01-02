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
let asked: any;
let answer: unknown;
const React = await import("react");
const convexReact = await import("convex/react");
const client: { query: () => Promise<unknown>; url?: string } = { query: () => new Promise(() => {}) };
const convexAuth = await import("@convex-dev/auth/react");
const httpReads = await import("../../lib/httpQuery");
let reads = 0;
let read: () => Promise<unknown> = async () => answer;
mock.module("@convex-dev/auth/react", () => ({ ...convexAuth, useAuthToken: () => "token" }));
mock.module("../../lib/httpQuery", () => ({ ...httpReads, httpQuery: () => { reads++; return read(); } }));
mock.module("convex/react", () => ({
  ...convexReact,
  useConvex: () => client,
  useQueries: (queries: Record<string, unknown>) => {
    const [, redraw] = React.useState(0);
    React.useEffect(() => { push = () => redraw((n) => n + 1); }, []);
    asking = "value" in queries;
    if (asking) asked = (queries.value as any).args;
    return asking ? { value: answer } : {};
  },
}));
let push = () => {};

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { splitRows } = await import("@codecast/shared/contracts/inboxSplit");
const { useRestingQuery, useSplitQueryNoThrow } = await import("../useSplitQuery");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  mock.module("@convex-dev/auth/react", () => convexAuth);
  mock.module("../../lib/httpQuery", () => httpReads);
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
  deliveries = reads = 0;
  read = async () => answer;
  client.url = undefined;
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

test("while changes keep coming it reads once a rest with no subscription open, and ends live", async () => {
  client.url = "https://server.test";
  await draw(<Inbox />);
  await pass(1_000);
  await arrive("two");
  for (const [n, t] of ["three", "four"].entries()) {
    answer = list(t);
    await pass(REST);
    expect([title(), asking, reads]).toEqual([t, false, n + 1]);
  }
  const before = deliveries;
  await pass(REST);
  expect([title(), asking, reads, deliveries]).toEqual(["four", true, 3, before]);
  await pass(60_000);
  expect([asking, reads]).toEqual([true, 3]);
});

test("a read that fails, or never answers, hands over to the subscription", async () => {
  client.url = "https://server.test";
  await draw(<Inbox />);
  await pass(1_000);
  await arrive("two");
  read = () => Promise.reject(new Error("offline"));
  answer = list("three");
  await pass(REST);
  expect([title(), reads]).toEqual(["three", 1]);
  let late = (_: unknown) => {};
  read = () => new Promise((done) => { late = done; });
  await pass(REST);
  expect([asking, reads]).toEqual([false, 2]);
  answer = list("four");
  await pass(20_000);
  expect(title()).toBe("four");
  await act(async () => late(list("old")));
  expect(title()).toBe("four");
});

test("a read still out when the window stops feeding is never handed on", async () => {
  client.url = "https://server.test";
  await draw(<Inbox />);
  await pass(1_000);
  await arrive("two");
  let late = (_: unknown) => {};
  read = () => new Promise((done) => { late = done; });
  await pass(REST);
  await draw(<Inbox on={false} />);
  await act(async () => late(list("old")));
  expect(shown).toBeUndefined();
});

/** A board whose args change under it, as the team inbox's do on a team switch. */
function Team({ team }: { team: string }) {
  shown = useRestingQuery(QUERY, { team }, REST).data;
  return null;
}

test("new args while it rests ask at once, and never draw or land the last ones' answer", async () => {
  client.url = "https://server.test";
  answer = "a1";
  await draw(<Team team="a" />);
  await pass(1_000);
  await act(async () => { answer = "a2"; push(); });
  expect([shown, asking]).toEqual(["a2", false]);
  let late = (_: unknown) => {};
  read = () => new Promise((done) => { late = done; });
  await pass(REST);
  answer = undefined;
  await draw(<Team team="b" />);
  expect([shown, asking, asked]).toEqual([undefined, true, { team: "b" }]);
  await act(async () => late("a3"));
  expect(shown).toBeUndefined();
  await act(async () => { answer = "b1"; push(); });
  expect([shown, asking]).toEqual(["b1", true]);
});

test("without a rest it stays live through every change", async () => {
  await draw(<Inbox rest={0} />);
  for (const t of ["two", "three", "four"]) {
    await pass(200);
    await arrive(t);
    expect([title(), asking]).toEqual([t, true]);
  }
});
