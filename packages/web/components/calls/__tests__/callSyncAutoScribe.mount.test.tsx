import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const ROOM = "dm:me:them";
const answers: Record<string, unknown> = {};
const realQuery = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: (q: any, args: unknown) => ({ data: args === "skip" ? undefined : answers[getFunctionName(q)] }),
}));
const realBase = { ...(await import("../../../hooks/useCallBaseFeeds")) };
mock.module("../../../hooks/useCallBaseFeeds", () => ({ ...realBase, useCallBaseFeeds: () => ({ enabled: true }) }));
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => ({}) }));
const asked: string[] = [];
const realManager = { ...(await import("../../../lib/calls/callManager")) };
mock.module("../../../lib/calls/callManager", () => ({
  ...realManager,
  bindConvex: () => {},
  isDeliberateRoom: (k: string | null) => k === ROOM,
  autoScribe: (k: string) => void asked.push(k),
}));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { useCallSync } = await import("../../../hooks/useCallSync");
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

function Probe() {
  useCallSync();
  return null;
}

test("a seated window asks to scribe an open record once two people are in the room", async () => {
  useInboxStore.setState((s: any) => ({
    ...s,
    currentUser: { ...(s.currentUser ?? {}), _id: "me", name: "Me" },
    call: { ...s.call, phase: "connected", roomKey: ROOM },
  }));
  answers["calls:getRoomOccupancy"] = { [ROOM]: [{ user_id: "me", room_key: ROOM }, { user_id: "them", room_key: ROOM }] };
  answers["transcripts:getLive"] = { transcript_id: "t1", started_by: null, scribe_beat_at: null, routes: [], tail: [] };
  answers["calls:getRoomKnocks"] = [];
  answers["callGuests:listGuestsWaiting"] = [];
  const host = dom.window.document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<Probe />));
  await act(async () => {});
  console.log("occupancy in store", JSON.stringify((useInboxStore.getState() as any).callOccupancy?.[ROOM]));
  expect(asked).toContain(ROOM);
  await act(async () => root.unmount());
});
