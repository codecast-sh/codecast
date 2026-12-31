// An answer drawn once is drawn from the store the next time: on the first
// frame, before the server has said anything.
import type { Root } from "react-dom/client";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { makeFunctionReference } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();

let authenticated = true;
let answer: unknown;
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useConvexAuth: () => ({ isAuthenticated: authenticated, isLoading: false }),
  useQueries: (queries: Record<string, unknown>) => Object.fromEntries(Object.keys(queries).map((k) => [k, answer])),
}));

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { useStoredQuery } = await import("../useStoredQuery");
const { clearProtectedInboxMemory, useInboxStore } = await import("../../store/inboxStore");
const { answerKey, flushAnswers, heldAnswer, MAX_ANSWER_CHARS } = await import("../../lib/queryAnswers");

afterAll(() => {
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const QUERY = makeFunctionReference<"query", { id: string }, any>("cards:facts");
const KEY = (scope = "personal") => answerKey(scope, QUERY, { id: "x" });
let root: Root;
let frames: any[];

function Card({ keep }: { keep?: boolean }) {
  const { data, live } = useStoredQuery(QUERY, { id: "x" }, { keep });
  frames.push([data, live]);
  return null;
}
const mount = async (props: { keep?: boolean } = {}) => {
  frames = [];
  root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));
  await act(async () => root.render(<Card {...props} />));
};
const rerender = () => act(async () => root.render(<Card />));
/** Draw the card once with an answer and leave. */
const drawnOnce = async (value: unknown, props: { keep?: boolean } = {}) => {
  answer = value;
  await mount(props);
  await act(async () => { flushAnswers(); root.unmount(); });
  answer = undefined;
};
const team = (id: string | null) => useInboxStore.setState((s: any) => ({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, active_team_id: id } } }));

beforeEach(() => {
  authenticated = true;
  answer = undefined;
  team(null);
  useInboxStore.setState({ queryAnswers: {} } as any);
});

test("a question answered before paints on the first frame, and the live answer replaces it", async () => {
  await drawnOnce({ title: "Held" });
  await mount();
  expect(frames[0]).toEqual([{ title: "Held" }, false]);
  answer = { title: "Newer" };
  await rerender();
  expect(frames.at(-1)).toEqual([{ title: "Newer" }, true]);
  await act(async () => root.unmount());
});

test("keeping an answer re-renders nobody who already has it live", async () => {
  answer = { title: "Live" };
  await mount();
  const drawn = frames.length;
  await act(async () => flushAnswers());
  expect(heldAnswer(KEY())).toEqual({ title: "Live" });
  expect(frames.length).toBe(drawn);
  await act(async () => root.unmount());
});

test("null from the server removes the held answer; null to a socket not signed in yet does not", async () => {
  await drawnOnce({ title: "Held" });
  authenticated = false;
  answer = null;
  await mount();
  expect(frames.at(-1)).toEqual([{ title: "Held" }, false]);
  authenticated = true;
  await rerender();
  expect(frames.at(-1)).toEqual([null, true]);
  expect(heldAnswer(KEY())).toBeUndefined();
  await act(async () => root.unmount());
});

test("leaving and coming straight back paints the answer before its store write has landed", async () => {
  answer = { title: "Just seen" };
  await mount();
  await act(async () => root.unmount());
  answer = undefined;
  expect((useInboxStore.getState() as any).queryAnswers).toEqual({});
  await mount();
  expect(frames[0]).toEqual([{ title: "Just seen" }, false]);
  await act(async () => { flushAnswers(); root.unmount(); });
});

test("one workspace's answer never paints in another", async () => {
  await drawnOnce({ title: "Personal" });
  team("team1");
  await mount();
  expect(frames[0]).toEqual([undefined, false]);
  await act(async () => root.unmount());
});

test("an answer too long, or one whose row has a collection, is not kept", async () => {
  await drawnOnce({ body: "x".repeat(MAX_ANSWER_CHARS + 1) });
  expect(heldAnswer(KEY())).toBeUndefined();
  await drawnOnce({ title: "Elsewhere" }, { keep: false });
  expect(heldAnswer(KEY())).toBeUndefined();
});

test("an answer still in hand when the workspace or account moves is not filed under the new one", async () => {
  answer = { title: "Personal" };
  await mount();
  await act(async () => flushAnswers());
  await act(async () => team("team1"));
  await act(async () => flushAnswers());
  expect(heldAnswer(KEY("team1"))).toBeUndefined();
  answer = { title: "Team" };
  await rerender();
  expect(heldAnswer(KEY("team1"))).toEqual({ title: "Team" });

  await act(async () => { clearProtectedInboxMemory(); team("team1"); });
  await act(async () => flushAnswers());
  expect(heldAnswer(KEY("team1"))).toBeUndefined();
  await act(async () => root.unmount());
});
