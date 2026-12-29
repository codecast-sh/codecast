import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { ConnectionState, DisconnectReason, RoomEvent } from "livekit-client";
import { replaceGlobals } from "../../test-helpers/globals";
import { useInboxStore } from "../../store/inboxStore";
import { FakeRoom } from "./fixtures/fakeRoom";

// A JOIN FOR ANOTHER ROOM, carried out by the voice host with a real call
// plane and a real walkie over a fake SFU: which seats hold the person where
// they are, which let them go, and that the seat they left stays left.

const realLivekit = { ...await import("livekit-client") };
afterAll(() => { mock.module("livekit-client", () => realLivekit); });
mock.module("livekit-client", () => ({ ...realLivekit, Room: FakeRoom }));

/** The recognizer: `heard` is what it has made of the burst so far, and
 *  `finishing` holds the release open the way the last sentence does. */
const realAsrPipe = { ...await import("../calls/asrPipe") };
afterAll(() => { mock.module("../calls/asrPipe", () => realAsrPipe); });
let heard: ((text: string) => void) | null = null;
let finishing: Promise<void> = Promise.resolve();
mock.module("../calls/asrPipe", () => ({
  ...realAsrPipe,
  openAsrPipe: (opts: any) => {
    heard = (text) => opts.events.onUtterance({ text });
    return { speaking: false, finish: () => finishing, close() {} };
  },
}));

const callManager = await import("../calls/callManager");
const walkie = await import("../calls/walkie");
const { otherJoinedLive } = await import("../../hooks/useWalkie");
const { observeWalkieUpgrade } = await import("../../hooks/useWalkieSync");
const { shell } = await import("../../test-helpers/voiceHostShell");

const A = "dm:me:ann";
const B = "channel:huddle";
const S = () => useInboxStore.getState();

let mutations: Array<{ name: string; args: any }> = [];
const named = (suffix: string) => mutations.filter((c) => c.name.endsWith(suffix));
const convex = {
  mutation: async (fn: any, args: any) => {
    const name = getFunctionName(fn);
    mutations.push({ name, args });
    if (name.endsWith("startVoiceBurst")) return { message_id: "msg-1" };
    return { ok: true, room_key: args?.room_key };
  },
  action: async () => ({ url: "wss://sfu.example", token: "tok" }),
  query: async () => ({}),
};

const track = (): any => ({ readyState: "live", stop() { this.readyState = "ended"; }, clone: () => track() });

let host: ReturnType<typeof shell>;
let restore: () => void;
let skew = 0;

beforeEach(() => {
  const now = Date.now;
  skew = 0;
  restore = replaceGlobals({
    window: undefined,
    navigator: { mediaDevices: { getUserMedia: async () => { const t = track(); return { getAudioTracks: () => [t] }; } } },
    document: { createElement: () => ({ style: {}, dataset: {}, appendChild() {}, remove() {} }), body: { appendChild() {} } },
  });
  Date.now = () => now() + skew;
  const undo = restore;
  restore = () => { Date.now = now; undo(); };
  host = shell({ host: true });
  FakeRoom.made = [];
  mutations = [];
  finishing = Promise.resolve();
  S().setCallState({ phase: "idle", roomKey: null, muted: true, error: null, speaking: [], camera: false });
  callManager.bindConvex(convex);
  walkie.bindWalkie(convex);
});

afterEach(async () => {
  walkie.observeWalkie({ bursts: [], doorOpen: false });
  await walkie.endWalkie();
  restore();
});

const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    // What useWalkieSync does on every move of the call plane.
    walkie.refreshWalkie();
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error(`never happened: ${what} (${JSON.stringify(S().call)})`);
};
const seatedIn = (roomKey: string) => until(`seated in ${roomKey}`, () => S().call.roomKey === roomKey && S().call.phase === "connected");
const join = (roomKey: string, opts: Record<string, unknown> = {}) =>
  walkie.runVoiceCommand("joinCall", [roomKey, { intent: "deliberate", ...opts }]);

const annTalks = { messageId: "m1", channelId: "c1", roomKey: A, fromUserId: "ann", fromName: "Ann", createdAt: 0 };
async function listenToAnn() {
  walkie.observeWalkie({ bursts: [{ ...annTalks, createdAt: Date.now() }], doorOpen: true });
  await seatedIn(A);
  expect(walkie.getWalkieStatus().liveRoom).toMatchObject({ key: A, mode: "listen" });
}

/** In B for good: A's room is closed, and nothing the walkie still had to do
 *  about A pulls the person back or hangs B up. */
async function staysInB() {
  await seatedIn(B);
  const [first, last] = [FakeRoom.made[0], FakeRoom.made.at(-1)!];
  expect(first.state).toBe(ConnectionState.Disconnected);
  expect(last.state).toBe(ConnectionState.Connected);
  expect(callManager.getRoom() as unknown).toBe(last);
  const rooms = FakeRoom.made.length;
  skew += 60_000;
  walkie.observeWalkie({ bursts: [{ ...annTalks, createdAt: Date.now() }], doorOpen: true });
  walkie.observeWalkie({ bursts: [], doorOpen: true });
  await new Promise((r) => setTimeout(r, 20));
  expect(walkie.getWalkieStatus().liveRoom).toBeNull();
  expect(S().call).toMatchObject({ roomKey: B, phase: "connected" });
  expect(last.state).toBe(ConnectionState.Connected);
  expect(FakeRoom.made).toHaveLength(rooms);
  expect(named("joinRoom").at(-1)!.args.room_key).toBe(B);
  expect(named("leaveRoom").filter((c) => c.args.room_key === B)).toEqual([]);
}

describe("a listening seat holds nobody back", () => {
  test("a Join elsewhere while a teammate's burst plays lands in the new room and stays there", async () => {
    await listenToAnn();
    await join(B);
    expect(host.shown).toBe(0);
    await staysInB();
  });

  test("so does one in the half minute after the burst, while the seat is still held", async () => {
    await listenToAnn();
    skew = 2_000;
    walkie.observeWalkie({ bursts: [], doorOpen: true });
    expect(S().call.roomKey).toBe(A);
    await join(B);
    expect(host.shown).toBe(0);
    await staysInB();
  });
});

describe("a call joined on purpose", () => {
  const ways: Array<[string, () => Promise<unknown>]> = [
    ["a Join", () => join(A)],
    ["a start", () => walkie.runVoiceCommand("startHuddle", [{ roomKey: A, toUserIds: ["ann"] }])],
    ["an answered ring", () => walkie.runVoiceCommand("acceptInvite", ["in1", A])],
    ["a call moved between windows", () => callManager.takeOverCall({ roomKey: A, mic: true, camera: false })],
    ["a call moved into a room the walkie listens in", async () => { await listenToAnn(); await callManager.takeOverCall({ roomKey: A, mic: true, camera: false }); }],
    ["Join live on a burst", async () => { await listenToAnn(); await walkie.runVoiceCommand("joinWalkieLive", [A, {}]); }],
    ["a seat rejoined after the media dropped", async () => {
      await join(A);
      const first = FakeRoom.made[0];
      first.emit(RoomEvent.Disconnected, DisconnectReason.SIGNAL_CLOSE);
      await until("the rejoin", () => FakeRoom.made.length > 1 && !S().call.reconnecting);
    }],
  ];
  for (const [name, seat] of ways) {
    test(`${name}: a plain Join elsewhere raises it, and switchRoom leaves it`, async () => {
      await seat();
      await seatedIn(A);
      await join(B);
      expect(host.shown).toBe(1);
      expect(S().call).toMatchObject({ roomKey: A, phase: "connected" });
      await join(B, { switchRoom: true });
      expect(host.shown).toBe(1);
      await staysInB();
    });
  }
});

async function talk() {
  await walkie.runVoiceCommand("startBurst", ["c1", A, "burst-1"]);
  await until("heard live", () => !!walkie.getWalkieStatus().sending?.heardLive);
  heard!("on my way");
  skew += 2_000;
}

describe("a teammate steps into my burst", () => {
  /** Their stamp lands on the roster, read as useWalkieUpgrade reads it; then
   *  I let go of the key. */
  async function annStepsIn() {
    await talk();
    S().syncTable("callOccupancy", { [A]: [{ user_id: "me" }, { user_id: "ann", user_name: "Ann", walkie_joined_at: Date.now() }] });
    expect(otherJoinedLive(S().callOccupancy[A] as any[], "me", walkie.getWalkieStatus().liveRoom!.since)).toBe(true);
    observeWalkieUpgrade(A, "Ann");
    await walkie.runVoiceCommand("endBurst", []);
    await seatedIn(A);
    expect(walkie.getWalkieStatus().sending).toBeNull();
    expect(S().call.muted).toBe(false);
  }

  test("a plain Join elsewhere raises that call, connected and with my microphone as it was", async () => {
    await annStepsIn();
    await join(B);
    expect(host.shown).toBe(1);
    await seatedIn(A);
    expect(S().call.muted).toBe(false);
    expect(FakeRoom.made.map((r) => r.state)).toEqual([ConnectionState.Connected]);
    expect(named("leaveRoom")).toEqual([]);
  });

  test("switchRoom leaves it", async () => {
    await annStepsIn();
    await join(B, { switchRoom: true });
    expect(host.shown).toBe(0);
    await staysInB();
  });
});

describe("a plain Join pressed while an answered ring waits for the server", () => {
  const before: Array<[string, () => Promise<unknown>]> = [
    ["from no call", async () => {}],
    ["from another call", () => join("dm:me:cy")],
    ["into the room the caller's burst is playing in", listenToAnn],
  ];
  for (const [name, seat] of before) {
    test(`${name}: raises the answered call and starts no second join`, async () => {
      await seat();
      let answer!: () => void;
      const held = new Promise<void>((r) => { answer = r; });
      callManager.bindConvex({
        ...convex,
        mutation: async (fn: any, args: any) => {
          if (getFunctionName(fn).endsWith("respondInvite")) await held;
          return convex.mutation(fn, args);
        },
      });
      const answering = walkie.runVoiceCommand("acceptInvite", ["in1", A]);
      await until("the answer going out", () => S().call.roomKey === A);
      await new Promise((r) => setTimeout(r, 5));
      await join(B);
      expect(host.shown).toBe(1);
      expect(S().call.roomKey).toBe(A);
      answer();
      await answering;
      await seatedIn(A);
      expect(named("joinRoom").filter((c) => c.args.room_key === B)).toEqual([]);
      expect(callManager.getRoom() as unknown).toBe(FakeRoom.made.at(-1));
    });
  }
});

describe("a Join pressed while the person is talking into a burst", () => {
  test("a plain Join raises the room and the words go on", async () => {
    await talk();
    await join(B);
    expect(host.shown).toBe(1);
    expect(walkie.getWalkieStatus().sending).toMatchObject({ roomKey: A, transcript: "on my way" });
    expect(S().call).toMatchObject({ roomKey: A, muted: false });
  });

  test("switchRoom lands the message first, and its release leaves the new huddle's microphone alone", async () => {
    await talk();
    await join(B, { switchRoom: true });
    await seatedIn(B);
    const order = mutations.map((m) => `${m.name.split(":")[1]} ${m.args.room_key ?? m.args.content ?? ""}`);
    expect(order).toContain("finalizeVoiceBurst on my way");
    expect(order.indexOf("finalizeVoiceBurst on my way")).toBeLessThan(order.indexOf(`joinRoom ${B}`));
    expect(walkie.getWalkieStatus().sending).toBeNull();
    expect(S().call.muted).toBe(false);
    await staysInB();
    expect(S().call.muted).toBe(false);
  });

  test("End pressed while the message is landing wins over the switch", async () => {
    await talk();
    let release!: () => void;
    finishing = new Promise((r) => { release = r; });
    const switching = join(B, { switchRoom: true });
    await walkie.runVoiceCommand("leaveCall", [A, true]);
    release();
    await switching;
    expect(S().call.phase).toBe("idle");
    expect(named("joinRoom").map((c) => c.args.room_key)).toEqual([A]);
  });
});
