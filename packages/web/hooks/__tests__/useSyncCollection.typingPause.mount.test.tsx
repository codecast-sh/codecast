// A push into a workspace or team collection waits for a pause in typing
// (ct-102784): each one runs a syncTable over the whole answer and wakes its
// subscribers, and a busy account's DOMWebSocket.onmessage held the main
// thread for up to a second between two keys. A viewer or entity feed (the
// open conversation, a page's own object) still applies on arrival.

import type { Root } from "react-dom/client";
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

mock.restore();
let answer: unknown = undefined;
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
  useQueries: () => ({ value: answer }),
}));

// The store loads before the DOM does, so it does not hydrate from IndexedDB.
const { useInboxStore } = await import("../../store/inboxStore");

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "http://localhost/" });
const restoreGlobals = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const { createRoot } = await import("react-dom/client");
const { makeFunctionReference } = await import("convex/server");
const { useSyncCollection, waitsForTypingPause } = await import(`${import.meta.dir}/../useSyncCollection.ts?fresh-typing-pause`);
const { noteInputForTests, TYPING_QUIET_MS } = await import("../../lib/inputQuiet");

const QUERY = makeFunctionReference<"query">("tasks:list");
const writes: Array<{ key: string; rows: any }> = [];
const realSyncTable = useInboxStore.getState().syncTable;
useInboxStore.setState({ syncTable: ((key: string, rows: any) => { writes.push({ key, rows }); }) as any });

afterAll(() => {
  useInboxStore.setState({ syncTable: realSyncTable });
  mock.module("convex/react", () => convexReact);
  closeDomWindow(dom);
  restoreGlobals();
});

function Feed({ storeKey }: { storeKey: string }) {
  useSyncCollection(storeKey, QUERY, {});
  return null;
}

let root: Root;
beforeEach(async () => {
  writes.length = 0;
  await new Promise((r) => setTimeout(r, TYPING_QUIET_MS + 20));
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("workspace and team collections wait; viewer and entity feeds do not", () => {
  expect(waitsForTypingPause("tasks")).toBe(true);
  expect(waitsForTypingPause("chatChannels")).toBe(true);
  expect(waitsForTypingPause("sessions")).toBe(false);
  expect(waitsForTypingPause("repoBrowse")).toBe(false);
});

test("a workspace push lands at once when nobody is typing", async () => {
  answer = [{ _id: "a" }];
  await act(async () => { root.render(<Feed storeKey="tasks" />); });
  expect(writes.map((w) => w.key)).toEqual(["tasks"]);
  await act(async () => { root.unmount(); });
});

test("a workspace push mid-typing writes nothing until the keys pause, then the newest answer", async () => {
  answer = [{ _id: "a" }];
  noteInputForTests();
  await act(async () => { root.render(<Feed storeKey="tasks" />); });
  answer = [{ _id: "a" }, { _id: "b" }];
  noteInputForTests();
  await act(async () => { root.render(<Feed storeKey="tasks" />); });
  await act(async () => { await sleep(50); });
  expect(writes).toEqual([]);
  await act(async () => { await sleep(TYPING_QUIET_MS + 100); });
  expect(writes.map((w) => w.rows.length)).toEqual([2]);
  await act(async () => { root.unmount(); });
});

test("an entity feed mid-typing applies on arrival", async () => {
  answer = [{ _id: "r" }];
  noteInputForTests();
  await act(async () => { root.render(<Feed storeKey="repoBrowse" />); });
  expect(writes.map((w) => w.key)).toEqual(["repoBrowse"]);
  await act(async () => { root.unmount(); });
});
