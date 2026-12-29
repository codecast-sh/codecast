// The call-sync hook over the real call manager: the window that asks to scribe
// is the one whose person joined on purpose, whenever they did (ct-115826).
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { ConnectionState, DisconnectReason, RoomEvent } from "livekit-client";
import { getFunctionName } from "convex/server";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { MAX_OCCUPANCY_ROOMS } from "@codecast/shared/contracts";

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
  static last: FakeRoom;
  private handlers = new Map<string, Array<(...args: any[]) => void>>();
  constructor() { FakeRoom.last = this; }
  state: ConnectionState = ConnectionState.Disconnected;
  remoteParticipants = new Map<string, any>();
  localParticipant = {
    identity: "me",
    name: "Me",
    setMicrophoneEnabled: async () => {},
    publishTrack: async (track: any) => ({ muted: false, track, mute: async () => {} }),
    getTrackPublication: () => undefined,
  };
  on(event: string, cb: (...args: any[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb]);
    return this;
  }
  emit(event: string, ...args: any[]) { for (const cb of this.handlers.get(event) ?? []) cb(...args); }
  off() { return this; }
  removeAllListeners() { return this; }
  async connect() { this.state = ConnectionState.Connected; }
  async disconnect() { this.state = ConnectionState.Disconnected; }
}
mock.module("livekit-client", () => ({ ...realLivekit, Room: FakeRoom }));

const ROOM = "dm:me:them";
const NO_ROOMS = {};
const answers: Record<string, unknown> = {
  "calls:getRoomOccupancy": { [ROOM]: [{ user_id: "me", room_key: ROOM }, { user_id: "them", room_key: ROOM }] },
  "transcripts:getLive": { transcript_id: "t1", started_by: null, scribe_beat_at: null, routes: [], tail: [] },
  "calls:getRoomKnocks": [],
  "callGuests:listGuestsWaiting": [],
};
const realQuery = { ...(await import("../../../hooks/useQueryNoThrow")) };
mock.module("../../../hooks/useQueryNoThrow", () => ({
  ...realQuery,
  useQueryNoThrow: (q: any, args: any) => {
    const name = getFunctionName(q);
    if (args === "skip") return { data: undefined };
    // The server answers for the rooms it was asked about, up to its cap.
    if (name === "calls:getRoomOccupancy" && !args.room_keys.slice(0, MAX_OCCUPANCY_ROOMS).includes(ROOM)) return { data: NO_ROOMS };
    return { data: answers[name] };
  },
}));
const realBase = { ...(await import("../../../hooks/useCallBaseFeeds")) };
mock.module("../../../hooks/useCallBaseFeeds", () => ({ ...realBase, useCallBaseFeeds: () => ({ enabled: true }) }));

let role = "scribe";
const mutations: string[] = [];
const convex = {
  mutation: async (fn: any, args: any) => {
    const name = getFunctionName(fn);
    mutations.push(name);
    if (name.endsWith("heartbeat")) return { ok: true };
    if (name === "transcripts:start") return { transcript_id: "t1", existing: true, role, elapsed_ms: 0 };
    return { room_key: args?.room_key };
  },
  action: async () => ({ url: "wss://sfu.example", token: "tok" }),
  query: async () => ({}),
};
const realConvex = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...realConvex, useConvex: () => convex }));

const tracked: Array<[string, Record<string, unknown>]> = [];
const realAnalytics = { ...(await import("../../../lib/analytics")) };
mock.module("../../../lib/analytics", () => ({ ...realAnalytics, track: (event: string, props: Record<string, unknown>) => tracked.push([event, props]) }));
const decisions = () => tracked.filter(([e]) => e === "call_scribe_decision").map(([, p]) => p);

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { useCallSync } = await import("../../../hooks/useCallSync");
const callManager = await import("../../../lib/calls/callManager");
afterAll(() => {
  mock.module("livekit-client", () => realLivekit);
  mock.module("../../../hooks/useQueryNoThrow", () => realQuery);
  mock.module("../../../hooks/useCallBaseFeeds", () => realBase);
  mock.module("convex/react", () => realConvex);
  mock.module("../../../lib/analytics", () => realAnalytics);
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
  tracked.length = 0;
  role = "scribe";
  useInboxStore.setState((s: any) => ({ ...s, currentUser: { _id: "me", name: "Me" }, chatRail: [], chatChannels: {}, callOccupancy: {} }));
});

test("a deliberate join asks to scribe the open record", () =>
  mounted(async () => {
    await act(async () => { await callManager.joinCall(ROOM, { intent: "deliberate" }); });
    await settle();
    expect(starts()).toBe(1);
  }));

// Every DM with a session is a `channel:` room, which sorts ahead of `dm:`. A
// person with more of them than the server answers for lost the roster of the
// DM they were seated in, so no window ever asked to transcribe it (ct-116041).
test("the room I am in keeps its roster behind a rail longer than the server answers for", () => {
  const ids = Array.from({ length: MAX_OCCUPANCY_ROOMS + 10 }, (_, i) => `c${i}`);
  useInboxStore.setState((s: any) => ({
    ...s,
    chatRail: ids.map((channel_id) => ({ channel_id })),
    chatChannels: Object.fromEntries(ids.map((_id) => [_id, { _id, kind: "public" }])),
  }));
  return mounted(async () => {
    await act(async () => { await callManager.joinCall(ROOM, { intent: "deliberate" }); });
    await settle();
    expect(decisions().at(-1)).toMatchObject({ roster: 2 });
    expect(starts()).toBe(1);
  });
});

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

// Giving the seat up clears the deliberate flag while the room still reads as
// seated. A decision traced in that gap says "nobody joined this on purpose",
// which is what a listening seat says.
for (const as of ["scribe", "observer"]) {
  test(`a seat (${as}) that moves to another window ends its trace, and the next call starts one`, () =>
    mounted(async () => {
      role = as;
      await act(async () => { await callManager.joinCall(ROOM, { intent: "deliberate" }); });
      await settle();
      expect(decisions().length).toBeGreaterThan(0);
      const asked = starts();
      await act(async () => { FakeRoom.last.emit(RoomEvent.Disconnected, DisconnectReason.DUPLICATE_IDENTITY); });
      await settle();
      expect(useInboxStore.getState().call.phase).toBe("idle");
      expect(decisions().filter((d) => !d.deliberate)).toEqual([]);
      expect(starts()).toBe(asked);

      tracked.length = 0;
      await act(async () => { await callManager.joinCall(ROOM, { intent: "deliberate" }); });
      await settle();
      expect(decisions().at(0)).toMatchObject({ verdict: "start", deliberate: true });
    }));
}
