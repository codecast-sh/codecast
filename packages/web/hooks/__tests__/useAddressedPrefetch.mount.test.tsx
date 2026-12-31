// A fetch made ahead of a click belongs to the account that asked: its answer never lands in the next one's store.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true });

let asked: Array<{ name: string; answer: (value: unknown) => void }> = [];
const convexReact = { ...(await import("convex/react")) };
const client = { query: (query: any) => new Promise((resolve) => { asked.push({ name: getFunctionName(query), answer: resolve }); }) };
mock.module("convex/react", () => ({ ...convexReact, useConvex: () => client, useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }) }));

const { createRoot } = await import("react-dom/client");
const { clearProtectedInboxMemory, useInboxStore } = await import("../../store/inboxStore");
const { flushAnswers } = await import("../../lib/queryAnswers");
const { useAddressedPrefetch } = await import("../useAddressedPrefetch");

const CONV = "c".repeat(32);
const signIn = (user: string, content: string) => useInboxStore.setState({
  currentUser: { _id: user }, warmProtectedIds: new Set([CONV]), messages: { [CONV]: [{ _id: `m-${user}`, content }] },
} as any);
const Feeder = () => { useAddressedPrefetch(); return null; };
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const root = createRoot(dom.window.document.body.appendChild(dom.window.document.createElement("div")));

beforeEach(() => { asked = []; clearProtectedInboxMemory(); });
afterAll(async () => {
  await act(async () => root.unmount());
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

const TASK = { _id: "t".repeat(32), short_id: "ct-4102", title: "Account A's task", comments: [] };
const PROPOSAL = { _id: "p".repeat(32), short_id: "op-7", title: "Account A's proposal", changes: [] };
const names = () => asked.map((a) => a.name).sort();

test("answers that come back after an account switch are dropped, and the next account asks for itself", async () => {
  signIn("a".repeat(32), "see ct-4102 and op-7");
  await act(async () => root.render(<Feeder />));
  const first = names();
  expect(first).toHaveLength(2);
  expect(first).toContain("orgProposals:get");
  const old = asked;
  asked = [];

  await act(async () => { clearProtectedInboxMemory(); signIn("b".repeat(32), "see ct-4102 and op-7"); });
  // The same questions, asked again: the first account's are not taken for asked, nor hold its slots.
  expect(names()).toEqual(first);
  for (const a of old) a.answer(a.name === "orgProposals:get" ? PROPOSAL : TASK);
  await settle();
  flushAnswers();
  const s = useInboxStore.getState() as any;
  expect([Object.keys(s.orgProposals ?? {}), Object.keys(s.queryAnswers ?? {}), Object.keys(s.tasks ?? {})]).toEqual([[], [], []]);

  for (const a of asked) a.answer(a.name === "orgProposals:get" ? { ...PROPOSAL, title: "B's" } : TASK);
  await settle();
  expect((useInboxStore.getState() as any).orgProposals[PROPOSAL._id].title).toBe("B's");
});
