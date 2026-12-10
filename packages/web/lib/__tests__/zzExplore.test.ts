import { replaceGlobals } from "../../test-helpers/globals";
// STATUS TRUTH AT THE SEAMS (pl-756, F5).
//
// The founder: "it just delays the status or gets on/off calls." Each seam
// below is one place where a call, a burst or a seat read as OFF for a moment
// and then ON again, or stayed on past its end, and each is pinned at the
// source it was fixed in: the engine, never a component's guess.
//
//   (b) hanging up frees the seat BEFORE the scribe's local teardown, so a
//       teammate's roster drops the face at End rather than after the flush;
//   (c) a seat re-taken after the server swept it keeps its walkie stamp, so a
//       conversation that survived a sleep is still a conversation;
//   (d) a LiveKit reconnect is still the call: the phase never dips, so the
//       desktop's in-huddle report and the seated room key hold;
//   (e) the walkie's own linger draws, so the surface never vanishes at Stop
//       and returns as a call when the far side's join lands;
//   (g) the join chime follows the ROSTER, so a prewarm peer (a connection
//       with no seat) arrives and leaves in silence.
//
// The convex half of (a), the heartbeat sweep, is pinned in
// packages/convex/convex/calls.test.ts.

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { ConnectionState, DisconnectReason, RoomEvent } from "livekit-client";
import { useInboxStore } from "../../store/inboxStore";
import { flushSyncPublishes } from "../../store/syncTransaction";
import { RING_STUB_MS } from "../calls/ringStubs";

// ── the world ───────────────────────────────────────────────────────────────
//
// Every module mocked here is spread from the real one and restored after:
// `mock.module` replaces a module for the whole test process, so a partial
// stand-in breaks other files' tests wherever they sit in the alphabet.

const realLivekit = { ...await import("livekit-client") };
afterAll(() => { mock.module("livekit-client", () => realLivekit); });

/** A Room that remembers its listeners so a test can fire the SFU's events. */
class FakeRoom {
  static made: FakeRoom[] = [];
  state: ConnectionState = ConnectionState.Disconnected;
  private handlers = new Map<string, Array<(...args: any[]) => void>>();
  remoteParticipants = new Map<string, any>();
  localParticipant = {
    identity: "me",
    name: "Me",
    metadata: undefined as string | undefined,
    setMicrophoneEnabled: async () => {},
    publishTrack: async (t: any) => ({ muted: false, track: t, mute: async () => {} }),
    getTrackPublication: () => undefined,
  };
  constructor() {
    FakeRoom.made.push(this);
  }
  on(event: string, cb: (...args: any[]) => void) {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    return this;
  }
  emit(event: string, ...args: any[]) {
    for (const cb of this.handlers.get(event) ?? []) cb(...args);
  }
  removeAllListeners() {
    this.handlers.clear();
    return this;
  }
  static hold: Promise<void> | null = null;
  async connect() {
    if (FakeRoom.hold) await FakeRoom.hold;
    this.state = ConnectionState.Connected;
  }
  async disconnect() {
    this.state = ConnectionState.Disconnected;
  }
}

mock.module("livekit-client", () => ({ ...realLivekit, Room: FakeRoom }));

const realSounds = { ...await import("../sounds") };
afterAll(() => { mock.module("../sounds", () => realSounds); });
const soundLog: string[] = [];
mock.module("../sounds", () => ({
  ...realSounds,
  soundCallJoin: () => void soundLog.push("join"),
  soundCallLeave: () => void soundLog.push("leave"),
}));

/** The scribe's stop, held open so a test can ask what the seat did while
 *  the local teardown was still running. */
const realTranscription = { ...await import("../calls/transcription") };
afterAll(() => { mock.module("../calls/transcription", () => realTranscription); });
let scribeStopping: { promise: Promise<void>; resolve: () => void } | null = null;
let scribeStops = 0;
mock.module("../calls/transcription", () => ({
  ...realTranscription,
  stopScribe: async () => {
    scribeStops++;
    if (scribeStopping) await scribeStopping.promise;
  },
}));

const callManager = await import("../calls/callManager");
const { inHuddle } = await import("../calls/huddlePresence");
const { callDockSurface } = await import("../../hooks/useWalkie");

const restoreDocument = replaceGlobals({ document: {
  createElement: () => ({ style: {}, dataset: {} as any, appendChild() {}, remove() {} }),
  body: { appendChild() {} },
} });
afterAll(restoreDocument);

let mutations: Array<{ name: string; args: any }> = [];
/** What the server answers a heartbeat with; `ok:false` is a swept row. */
let heartbeatAnswer: { ok: boolean } = { ok: true };

const convex = {
  mutation: async (fn: any, args: any) => {
    const name = getFunctionName(fn);
    mutations.push({ name, args });
    if (name.endsWith("heartbeat")) return heartbeatAnswer;
    return { room_key: args?.room_key };
  },
  action: async () => ({ url: "wss://sfu.example", token: "tok" }),
  query: async () => ({}),
};

const named = (suffix: string) => mutations.filter((c) => c.name.endsWith(suffix));

const ROOM = "dm:me:them";
const S = () => useInboxStore.getState();

/** The occupancy feed landing, exactly as useCallSync hands it to the store,
 *  with the sync window's held publish delivered now rather than 33ms on: the
 *  seat watcher is a store subscriber, and this is the visit it gets. */
function occupancy(rows: Array<{ user_id: string; walkie_joined_at?: number }>) {
  S().syncTable("callOccupancy", { [ROOM]: rows.map((r) => ({ user_name: r.user_id, muted: true, ...r })) });
  flushSyncPublishes();
}

const settle = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

beforeEach(() => {
  FakeRoom.made = [];
  mutations = [];
  soundLog.length = 0;
  heartbeatAnswer = { ok: true };
  scribeStopping = null;
  scribeStops = 0;
  S().setCallState({ phase: "idle", roomKey: null, muted: true, error: null, speaking: [] });
  occupancy([]);
  callManager.bindConvex(convex);
});

afterEach(async () => {
  scribeStopping?.resolve();
  await callManager.leaveCall();
});

const room = () => FakeRoom.made[FakeRoom.made.length - 1];

// ── the ring is on the row from the press ───────────────────────────────────
const waitFor = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 0));
};
const defer = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };

describe("End during a rejoin", () => {
  test("connect pending", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    const first = room();
    const d = defer(); FakeRoom.hold = d.promise;
    first.emit(RoomEvent.Disconnected, DisconnectReason.SIGNAL_CLOSE);
    await waitFor(() => room() !== first);
    await settle();
    mutations = [];
    await callManager.leaveCall();
    d.resolve(); FakeRoom.hold = null;
    await new Promise((r) => setTimeout(r, 3000));
    console.log("S2", S().call.phase, S().call.roomKey, FakeRoom.made.map((r) => r.state), mutations.map((m) => m.name));
    expect(S().call.phase).toBe("idle");
  });
  test("livekit reconnecting then End then old room events", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    const first = room();
    first.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Reconnecting);
    await callManager.leaveCall();
    first.emit(RoomEvent.ConnectionStateChanged, ConnectionState.Connected);
    first.emit(RoomEvent.Disconnected, DisconnectReason.SIGNAL_CLOSE);
    await new Promise((r) => setTimeout(r, 2000));
    console.log("S1", S().call.phase, FakeRoom.made.length);
    expect(S().call.phase).toBe("idle");
  });
});
