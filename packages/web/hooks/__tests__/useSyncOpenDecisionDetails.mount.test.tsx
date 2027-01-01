// Every open decision's page context is read once per change. Held live, every
// heartbeat of any session that asked ran the whole batch again.
import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
});

let auth = { settled: false, identityLost: false };
let clock = 1;
let fails = false;
const asked: string[][] = [];
const words: Record<string, string> = {};
const convex = {
  query: async (_q: unknown, { decision_ids }: { decision_ids: string[] }) => {
    asked.push([...decision_ids].sort());
    if (fails) throw new Error("server");
    return decision_ids.map((id) => ({ decision: card(id), doc: { _id: `doc-${id}`, content: words[id] ?? "first", updated_at: 5 }, ladder: [], asked_users: [] }));
  },
};
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => convex }));
const realAuth = { ...(await import("../useServerAuthSettled")) };
mock.module("../useServerAuthSettled", () => ({ ...realAuth, useServerAuthState: () => auth }));
const realClock = { ...(await import("../useCoarseNow")) };
mock.module("../useCoarseNow", () => ({ ...realClock, useCoarseNow: () => clock }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { useSyncOpenDecisionDetails } = await import("../useSyncDecisionDetail");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); mock.restore(); });

const card = (id: string, more: object = {}) => ({ _id: id, conversation_id: `c-${id}`, status: "pending", question: id, options: [], created_at: 1, doc_id: `doc-${id}`, ...more }) as any;
const setRows = (rows: any[]) => useInboxStore.setState({ sessionDecisions: Object.fromEntries(rows.map((r) => [r._id, r])) } as any);
const Feeder = () => { useSyncOpenDecisionDetails(); return null; };

test("reads each open decision once, and again only for what changed", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const draw = () => act(async () => { root.render(<Feeder />); });
  const store = (fn: () => void) => act(async () => fn());
  const since = () => asked.splice(0);
  const detail = (id: string) => (useInboxStore.getState().decisionDetails as any)[id];

  setRows([card("a"), card("b"), card("done", { status: "answered" })]);
  await draw();
  expect(since()).toEqual([]); // the server has not confirmed who is asking
  auth = { settled: true, identityLost: false };
  await draw();
  expect(since()).toEqual([["a", "b"]]);
  expect(detail("a").doc.content).toBe("first");

  // A live field on a row, and the answer's own write to it, ask nothing.
  await store(() => setRows([card("a", { session_title: "New title" }), card("b"), card("done", { status: "answered" })]));
  expect(since()).toEqual([]);

  // One opens, one is edited, one goes up its ladder: each is read alone.
  await store(() => setRows([card("a"), card("b"), card("c")]));
  expect(since()).toEqual([["c"]]);
  words.a = "second";
  await store(() => setRows([card("a", { updated_at: 9 }), card("b"), card("c")]));
  expect(since()).toEqual([["a"]]);
  expect(detail("a").doc.content).toBe("second");
  const rows = [card("a", { updated_at: 9 }), card("b", { holder_key: "role:r" }), card("c")];
  await store(() => setRows(rows));
  expect(since()).toEqual([["b"]]);

  // Its document: only when newer than the copy held.
  await store(() => useInboxStore.setState({ docs: { "doc-c": { _id: "doc-c", updated_at: 5 } } } as any));
  expect(since()).toEqual([]);
  await store(() => useInboxStore.setState({ docs: { "doc-c": { _id: "doc-c", updated_at: 6 } } } as any));
  expect(since()).toEqual([["c"]]);

  // The refresh reads them all; a failed one keeps what is held and is asked again.
  fails = true;
  clock = 2;
  await draw();
  expect(since()).toEqual([["a", "b", "c"]]);
  expect(detail("a").doc.content).toBe("second");
  fails = false;
  await store(() => setRows([...rows, card("d")]));
  expect(since()).toEqual([["a", "b", "c", "d"]]);

  // An anonymous socket asks nothing.
  auth = { settled: true, identityLost: true };
  clock = 3;
  await draw();
  expect(since()).toEqual([]);
  await act(async () => root.unmount());
});
