// The Answered view's reads belong to the account and the view that asked: an
// older page or a search that comes back after a sign-in as someone else, or
// after the view closed, never reaches the store. The walk waits for the live
// feed to say where its rows end, and a failed page waits for a press.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });

type Asked = { name: string; args: any; answer: (value: unknown) => void; fail: (err: Error) => void };
let asked: Asked[] = [];
const convexReact = { ...(await import("convex/react")) };
const client = { query: (query: any, args: any) => new Promise((answer, fail) => { asked.push({ name: getFunctionName(query), args, answer, fail }); }) };
mock.module("convex/react", () => ({ ...convexReact, useConvex: () => client }));

const { createRoot } = await import("react-dom/client");
const { clearProtectedInboxMemory, useInboxStore } = await import("../../store/inboxStore");
const { olderAnswerHeld } = await import("../../lib/decisions/answeredHeld");
const { useAnsweredHistory, useAnsweredSearch } = await import("../useAnsweredHistory");

const WS = "team:" + "t".repeat(32);
const CARD = "d".repeat(32);
const AT = Date.now() - 30 * 86_400_000;
const PAGE = { page: [{ _id: CARD, status: "answered", in_queue: false, team_workspace: WS, resolved_at: AT, created_at: AT, question: "A's private card", options: [] }], isDone: false, continueCursor: "c" };

let history: ReturnType<typeof useAnsweredHistory>;
let search: ReturnType<typeof useAnsweredSearch>;
const View = ({ reach }: { reach: number | null }) => { history = useAnsweredHistory(WS, reach); search = useAnsweredSearch(WS); return null; };
let root: ReturnType<typeof createRoot>;
const draw = (reach: number | null = -Infinity) => act(async () => root.render(<View reach={reach} />));
const signIn = (user: string) => act(async () => { clearProtectedInboxMemory(); useInboxStore.setState({ currentUser: { _id: user.repeat(32) } } as any); });
const settle = (ms = 5) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const cards = () => Object.keys((useInboxStore.getState() as any).sessionDecisions ?? {});

beforeEach(async () => {
  if (root) await act(async () => root.unmount());
  asked = [];
  await signIn("a");
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
});
afterAll(async () => {
  await act(async () => root.unmount());
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

test("an older page that comes back after an account switch is dropped, and the next account walks from its own start", async () => {
  await draw();
  await act(async () => history.loadOlder());
  asked[0].answer(PAGE);
  await settle();
  expect(cards()).toEqual([CARD]);
  expect(history.reachedBack).toBe(AT);
  await act(async () => history.loadOlder());
  expect(asked[1].args.paginationOpts.cursor).toBe("c");

  await signIn("b");
  expect(olderAnswerHeld(CARD, WS, AT)).toBe(false);
  asked[1].answer(PAGE);
  await settle();
  expect(cards()).toEqual([]);
  expect([history.reachedBack, history.loading]).toEqual([Infinity, false]);
  await act(async () => history.loadOlder());
  expect(asked[2].args.paginationOpts.cursor).toBeNull();
});

test("a search that comes back after an account switch is dropped, and the words are asked again for the next account", async () => {
  await draw();
  await act(async () => search.setQuery("private"));
  await settle(300);
  expect(asked.map((a) => a.name)).toEqual(["decisionTeamList:searchAnswered"]);
  await signIn("b");
  asked[0].answer(PAGE);
  await settle(300);
  expect([cards(), search.hits.size, asked.length]).toEqual([[], 0, 2]);
  asked[1].answer(PAGE);
  await settle();
  expect([...search.hits]).toEqual([CARD]);
});

test("reads that come back after the view closed are dropped", async () => {
  await draw();
  await act(async () => history.loadOlder());
  await act(async () => search.setQuery("private"));
  await settle(300);
  expect(asked).toHaveLength(2);
  await act(async () => root.unmount());
  for (const a of asked) a.answer(PAGE);
  await settle();
  expect(cards()).toEqual([]);
});

test("the walk waits for the live feed, then starts where its rows end", async () => {
  await draw(null);
  await act(async () => history.loadOlder());
  expect([asked.length, history.loading]).toEqual([0, true]);
  const oldest = Date.now() - 3 * 86_400_000;
  await draw(oldest);
  expect(history.loading).toBe(false);
  await act(async () => history.loadOlder());
  expect(asked[0].args.before).toBe(oldest + 1);
});

test("a failed page says so, and the next ask reads the same page again", async () => {
  await draw();
  await act(async () => history.loadOlder());
  asked[0].fail(new Error("offline"));
  await settle();
  expect([history.failed, history.loading, history.done, asked.length]).toEqual([true, false, false, 1]);
  await act(async () => history.loadOlder());
  expect(asked[1].args).toEqual(asked[0].args);
  expect(history.failed).toBe(false);
});
