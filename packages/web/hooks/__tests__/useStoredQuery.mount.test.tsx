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
/** Subscriptions the last render asked for. */
let asked = 0;
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useConvexAuth: () => ({ isAuthenticated: authenticated, isLoading: false }),
  useQueries: (queries: Record<string, unknown>) => {
    asked = Object.keys(queries).length;
    return Object.fromEntries(Object.keys(queries).map((k) => [k, answer]));
  },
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

function Card({ keep, once, every, id = "x" }: { keep?: boolean; once?: boolean; every?: number; id?: string }) {
  const { data, live } = useStoredQuery(QUERY, { id }, { keep, once, every });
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

test("once: reads the answer, lets the subscription go, and asks again for new args or when turned live", async () => {
  const draw = (props: { once?: boolean; id?: string }) => act(async () => root.render(<Card {...props} />));
  answer = { title: "First" };
  await mount();
  await draw({ once: true });
  expect(asked).toBe(0);
  answer = { title: "Second" };
  await draw({ once: true });
  expect(frames.at(-1)).toEqual([{ title: "First" }, true]);
  await draw({ once: true, id: "y" });
  expect(frames.at(-1)).toEqual([{ title: "Second" }, true]);
  expect(asked).toBe(0);
  answer = undefined;
  await draw({ once: false, id: "y" });
  expect(asked).toBe(1);
  expect(frames.at(-1)).toEqual([{ title: "Second" }, false]); // painted while the live one is on its way
  await act(async () => root.unmount());
});

test("once: turned back on, it keeps what the live answer last said, not what it read before", async () => {
  const draw = (once: boolean) => act(async () => root.render(<Card once={once} keep={false} />));
  answer = { title: "Folded" };
  await mount({ keep: false });
  await draw(true);
  answer = { title: "Opened" };
  await draw(false);
  expect(frames.at(-1)).toEqual([{ title: "Opened" }, true]);
  await draw(true);
  expect(frames.at(-1)).toEqual([{ title: "Opened" }, true]);
  expect(asked).toBe(0);
  await act(async () => root.unmount());
});

test("once: another account's read is never drawn", async () => {
  answer = { title: "Mine" };
  await mount();
  await act(async () => root.render(<Card once />));
  expect(asked).toBe(0);
  answer = undefined;
  await act(async () => { clearProtectedInboxMemory(); });
  expect(asked).toBe(1);
  expect(frames.at(-1)[0]).toBeUndefined();
  await act(async () => root.unmount());
});

test("every: lets go after each answer and asks again on its clock, drawing the last answer meanwhile", async () => {
  const draw = () => act(async () => root.render(<Card every={60} />));
  const wait = (ms: number) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
  answer = { title: "First" };
  await mount({ every: 60 } as any);
  expect(asked).toBe(0);
  expect(frames.at(-1)).toEqual([{ title: "First" }, true]);
  // Nothing is asked before its time, whatever the server would say.
  answer = { title: "Second" };
  await draw();
  expect(asked).toBe(0);
  expect(frames.at(-1)).toEqual([{ title: "First" }, true]);
  // Its time comes while the server is slow: the first answer stays drawn until the second lands.
  answer = undefined;
  await wait(120);
  expect(asked).toBe(1);
  expect(frames.at(-1)).toEqual([{ title: "First" }, true]);
  answer = { title: "Second" };
  await draw();
  expect(asked).toBe(0);
  expect(frames.at(-1)).toEqual([{ title: "Second" }, true]);
  // And again, for as long as it is mounted.
  answer = { title: "Third" };
  await wait(120);
  expect(frames.at(-1)).toEqual([{ title: "Third" }, true]);
  expect(asked).toBe(0);
  await act(async () => root.unmount());
});

test("every: another account's read is never drawn, and its clock dies with it", async () => {
  answer = { title: "Mine" };
  await mount({ every: 60 } as any);
  expect(asked).toBe(0);
  answer = undefined;
  await act(async () => { clearProtectedInboxMemory(); });
  expect(asked).toBe(1);
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  expect(frames.at(-1)[0]).toBeUndefined();
  await act(async () => root.unmount());
});
