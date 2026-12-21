// The call-sync hook over the real call manager: the window that asks to scribe
// is the one whose person joined on purpose, whenever they did (ct-115826).
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { ConnectionState } from "livekit-client";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const realLivekit = { ...(await import("livekit-client")) };
class FakeRoom {
  state: ConnectionState = ConnectionState.Disconnected;
  remoteParticipants = new Map<string, any>();
  localParticipant = {
    identity: "me",
    name: "Me",
    setMicrophoneEnabled: async () => {},
    publishTrack: async (track: any) => ({ muted: false, track, mute: async () => {} }),
    getTrackPublication: () => undefined,
  };
  on() { return this; }
  off() { return this; }
  removeAllListeners() { return this; }
  async connect() { this.state = ConnectionState.Connected; }
  async disconnect() { this.state = ConnectionState.Disconnected; }
}
mock.module("livekit-client", () => ({ ...realLivekit, Room: FakeRoom }));

const ROOM = "dm:me:them";
const answers: Record<string, unknown> = {
  "calls:getRoomOccupancy": { [ROOM]: [{ user_id: "me", room_key: ROOM }, { user_id: "them", room_key: ROOM }] },
  "transcripts:getLive": { transcript_id: "t1", started_by: null, scribe_beat_at: null, routes: [], tail: [] },
  "calls:getRoomKnocks": [],
  "callGuests:listGuestsWaiting": [],
};
const realQuery = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: (q: any, args: unknown) => ({ data: args === "skip" ? undefined : answers[getFunctionName(q)] }),
}));
const realBase = { ...(await import("../../../hooks/useCallBaseFeeds")) };
mock.module("../../../hooks/useCallBaseFeeds", () => ({ ...realBase, useCallBaseFeeds: () => ({ enabled: true }) }));

const mutations: string[] = [];
const convex = {
  mutation: async (fn: any, args: any) => {
    const name = getFunctionName(fn);
    mutations.push(name);
    if (name.endsWith("heartbeat")) return { ok: true };
    if (name === "transcripts:start") return { transcript_id: "t1", existing: true, role: "scribe", elapsed_ms: 0 };
    return { room_key: args?.room_key };
  },
  action: async () => ({ url: "wss://sfu.example", token: "tok" }),
  query: async () => ({}),
};
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => convex }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { useCallSync } = await import("../../../hooks/useCallSync");
const callManager = await import("../../../lib/calls/callManager");
afterAll(() => {
  mock.module("livekit-client", () => realLivekit);
  mock.module("../../../hooks/useQueryNoThrow", () => realQuery);
  mock.module("../../../hooks/useCallBaseFeeds", () => realBase);
  mock.module("convex/react", () => realConvex);
  closeDomWindow(dom);
  restoreGlobals();
});

function Probe() {
  useCallSync();
  return null;
}
const settle = () => act(async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); });
const starts = () => mutations.filter((m) => m === "transcripts:start").length;

async function mounted(run: () => Promise<void>) {
  const root = createRoot(dom.window.document.createElement("div"));
  await act(async () => root.render(<Probe />));
  try {
    await run();
  } finally {
    await act(async () => { await callManager.leaveCall(); });
    await act(async () => root.unmount());
  }
}

beforeEach(() => {
  mutations.length = 0;
  useInboxStore.setState((s: any) => ({ ...s, currentUser: { _id: "me", name: "Me" } }));
});

test("a deliberate join asks to scribe the open record", () =>
  mounted(async () => {
    await act(async () => { await callManager.joinCall(ROOM, { intent: "deliberate" }); });
    await settle();
    expect(starts()).toBe(1);
  }));

test("a listening seat never asks, and asks once its person joins on purpose", () =>
  mounted(async () => {
    await act(async () => { await callManager.joinCall(ROOM, { intent: "listen" }); });
    await settle();
    expect(useInboxStore.getState().call.phase).toBe("connected");
    expect(starts()).toBe(0);
    // Roster and live record have settled: the join itself is the only change.
    await act(async () => { await callManager.joinCall(ROOM, { intent: "deliberate" }); });
    await settle();
    expect(starts()).toBe(1);
  }));
