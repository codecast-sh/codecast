import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { ConnectionState } from "livekit-client";
import { replaceGlobals } from "../../test-helpers/globals";

const realLivekit = { ...await import("livekit-client") };
afterAll(() => { mock.module("livekit-client", () => realLivekit); });
class FakeRoom {
  static made: FakeRoom[] = [];
  state: ConnectionState = ConnectionState.Disconnected;
  private handlers = new Map<string, Array<(...args: any[]) => void>>();
  remoteParticipants = new Map<string, any>();
  localParticipant = {
    identity: "me", name: "Me", metadata: undefined as string | undefined,
    setMicrophoneEnabled: async () => {},
    publishTrack: async (t: any) => ({ muted: false, track: t, mute: async () => {} }),
    getTrackPublication: () => undefined,
  };
  constructor() { FakeRoom.made.push(this); }
  on(event: string, cb: (...args: any[]) => void) { const l = this.handlers.get(event) ?? []; l.push(cb); this.handlers.set(event, l); return this; }
  off() { return this; }
  emit(event: string, ...args: any[]) { for (const cb of this.handlers.get(event) ?? []) cb(...args); }
  removeAllListeners() { this.handlers.clear(); return this; }
  async connect() { this.state = ConnectionState.Connected; }
  async disconnect() { this.state = ConnectionState.Disconnected; }
}
mock.module("livekit-client", () => ({ ...realLivekit, Room: FakeRoom }));

const tracked: Array<[string, Record<string, unknown>]> = [];
const realAnalytics = { ...(await import("../analytics")) };
mock.module("../analytics", () => ({ ...realAnalytics, track: (event: string, props: Record<string, unknown>) => tracked.push([event, props]) }));
afterAll(() => { mock.module("../analytics", () => realAnalytics); });

const callManager = await import("../calls/callManager");
const { traceScribeDecision, SCRIBE_TRACE_CAP, _resetScribeTraceForTests } = await import("../calls/scribeTrace");
const restoreDocument = replaceGlobals({ document: {
  createElement: () => ({ style: {}, dataset: {} as any, appendChild() {}, remove() {} }),
  body: { appendChild() {} },
} });
afterAll(restoreDocument);

let startAnswer: unknown = { transcript_id: "t1", existing: true, role: "scribe", elapsed_ms: 0 };
const mutations: string[] = [];
const convex = {
  mutation: async (fn: any, args: any) => {
    const name = getFunctionName(fn);
    mutations.push(name);
    if (name.endsWith("heartbeat")) return { ok: true };
    if (name === "transcripts:start") {
      if (startAnswer instanceof Error) throw startAnswer;
      return startAnswer;
    }
    return { room_key: args?.room_key };
  },
  action: async () => ({ url: "wss://sfu.example", token: "tok" }),
  query: async () => ({}),
};
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const of = (event: string) => tracked.filter(([e]) => e === event).map(([, p]) => p);
const ROOM = "dm:me:them";

beforeEach(() => {
  tracked.length = 0;
  mutations.length = 0;
  _resetScribeTraceForTests();
});

// ct-115826: every way the auto-scribe declines is silent, and when no desktop
// seat asked to scribe nothing said why. Each step now reports itself.
describe("scribe trace", () => {
  test("a seat says it was deliberate, and an ask that became the scribe says so", async () => {
    callManager.bindConvex(convex as any);
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    await settle();
    expect(of("call_scribe_seat")).toEqual([{ room: "dm", deliberate: true, rejoin: false }]);
    callManager.autoScribe(ROOM);
    await settle();
    expect(mutations).toContain("transcripts:start");
    expect(of("call_scribe_ask")).toEqual([{ room: "dm", outcome: "scribe" }]);
    await callManager.leaveCall();
  });

  test("a guard that returns names itself, and a thrown start reports only its class", async () => {
    callManager.bindConvex(convex as any);
    callManager.autoScribe(ROOM);
    expect(of("call_scribe_ask")).toEqual([{ room: "dm", outcome: "no_room" }]);

    await callManager.joinCall(ROOM, { intent: "deliberate" });
    await settle();
    callManager.autoScribe("channel:elsewhere");
    expect(of("call_scribe_ask").at(-1)).toEqual({ room: "channel", outcome: "other_room" });

    startAnswer = new TypeError("secret words from the server");
    callManager.autoScribe(ROOM);
    callManager.autoScribe(ROOM);
    await settle();
    expect(of("call_scribe_ask").slice(-2)).toEqual([
      { room: "dm", outcome: "in_flight" },
      { room: "dm", outcome: "error", error: "TypeError" },
    ]);
    expect(JSON.stringify(tracked)).not.toContain("secret");
    startAnswer = { transcript_id: "t1", existing: true, role: "observer" };
    await callManager.leaveCall();
  });

  test("a decision is sent when it changes, and each room is capped", () => {
    const input = {
      roomKey: ROOM, connected: true, deliberate: false, transcribeOff: false,
      rosterIds: ["me", "them"], meId: "me", live: { startedBy: null }, scribeActive: false,
    };
    traceScribeDecision(input, "hold");
    traceScribeDecision(input, "hold");
    expect(of("call_scribe_decision")).toEqual([
      { room: "dm", verdict: "hold", deliberate: false, roster: 2, live: "open", me: true, scribe_active: false, transcribe_off: false, lapsed: false },
    ]);
    for (let n = 0; n < SCRIBE_TRACE_CAP * 2; n++) traceScribeDecision({ ...input, rosterIds: Array(n + 3).fill("x") }, "hold");
    expect(of("call_scribe_decision")).toHaveLength(SCRIBE_TRACE_CAP);
  });
});
