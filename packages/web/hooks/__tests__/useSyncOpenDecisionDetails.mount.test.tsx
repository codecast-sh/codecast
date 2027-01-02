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
let gate: Promise<void> | undefined; // holds answers back until it settles
const asked: string[][] = [];
const words: Record<string, string> = {};
const convex = {
  query: async (_q: unknown, { decision_ids }: { decision_ids: string[] }) => {
    asked.push([...decision_ids].sort());
    if (fails) throw new Error("server");
    const answer = decision_ids.map((id) => ({ decision: card(id), doc: { _id: `doc-${id}`, content: words[id] ?? "first", updated_at: 5 }, ladder: [], asked_users: [] }));
    await gate;
    return answer;
  },
};
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => convex }));
const realAuth = { ...(await import("../useServerAuthSettled")) };
mock.module("../useServerAuthSettled", () => ({ ...realAuth, useServerAuthState: () => auth }));
const realClock = { ...(await import("../useCoarseNow")) };
mock.module("../useCoarseNow", () => ({ ...realClock, useCoarseNow: () => clock }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore, clearProtectedInboxMemory } = await import("../../store/inboxStore");
const { useSyncOpenDecisionDetails } = await import("../useSyncDecisionDetail");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); mock.restore(); });

const card = (id: string, more: object = {}) => ({ _id: id, conversation_id: `c-${id}`, status: "pending", question: id, options: [], created_at: 1, doc_id: `doc-${id}`, ...more }) as any;
const setRows = (rows: any[]) => useInboxStore.setState({ sessionDecisions: Object.fromEntries(rows.map((r) => [r._id, r])) } as any);
const Feeder = () => { useSyncOpenDecisionDetails(); return null; };
const signIn = (id: string) => useInboxStore.setState({ currentUser: { _id: id } } as any);
const store = (fn: () => void) => act(async () => fn());
const since = () => asked.splice(0);
const detail = (id: string) => (useInboxStore.getState().decisionDetails as any)[id];
/** Mount on a fresh store with these rows, every answer held back until release(). */
async function heldBack(rows: any[]) {
  clearProtectedInboxMemory();
  signIn("u1");
  setRows(rows);
  auth = { settled: true, identityLost: false };
  let release!: () => void;
  gate = new Promise((r) => { release = r; });
  since();
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => { root.render(<Feeder />); });
  return { root, release: () => act(async () => { release(); gate = undefined; }) };
}

test("reads each open decision once, and again only for what changed", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const draw = () => act(async () => { root.render(<Feeder />); });
  signIn("u1");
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

test("an answer on its way when the account's store is cleared never lands", async () => {
  const { root, release } = await heldBack([card("a")]);
  expect(since()).toEqual([["a"]]);
  await store(() => clearProtectedInboxMemory());
  await release();
  expect(detail("a")).toBeUndefined();
  expect(useInboxStore.getState().sessionDecisions).toEqual({});
  // Nor in the next account's, though it lists the same decision: that account reads its own.
  await act(async () => root.unmount());
  const next = await heldBack([card("a")]);
  since();
  await store(() => signIn("u2"));
  expect(since()).toEqual([["a"]]);
  await store(() => useInboxStore.setState({ currentUser: null } as any));
  await next.release();
  expect(detail("a")).toBeUndefined();
  await act(async () => next.root.unmount());
});

test("a late answer leaves a decision that closed or changed as it is, and the rest of its batch lands", async () => {
  words.a = words.b = words.c = "old";
  const { root, release } = await heldBack([card("a"), card("b"), card("c")]);
  expect(since()).toEqual([["a", "b", "c"]]);
  words.b = "new";
  await store(() => setRows([card("a", { status: "answered", answer_index: 0 }), card("b", { updated_at: 9 }), card("c")]));
  expect(since()).toEqual([["b"]]);
  await release();
  const rows = useInboxStore.getState().sessionDecisions as any;
  expect(rows.a).toMatchObject({ status: "answered", answer_index: 0 });
  expect(detail("a")).toBeUndefined();
  expect(detail("b").doc.content).toBe("new");
  expect(detail("c").doc.content).toBe("old");

  // One that reopens is read again.
  await store(() => setRows([card("a"), rows.b, rows.c]));
  expect(since().flat()).toContain("a");
  expect(detail("a").doc.content).toBe("old");
  await act(async () => root.unmount());
});

test("of two reads of one decision, the older answer landing last changes nothing", async () => {
  words.a = "old";
  const first = await heldBack([card("a")]);
  words.a = "new";
  gate = undefined;
  await store(() => setRows([card("a", { updated_at: 9 })]));
  expect(detail("a").doc.content).toBe("new");
  await first.release();
  expect(detail("a").doc.content).toBe("new");
  await act(async () => first.root.unmount());
});
