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
  async connect() {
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

describe("the ring out is on the row before the invite lands", () => {
  // The store outlives a test: a live stub from the last one is withdrawn
  // (an expired clock is how the engine withdraws one too).
  beforeEach(() => {
    const stale = (S().myCalls?.outgoing ?? []).filter((r: any) => String(r._id).startsWith("stub:")).map((r: any) => ({ ...r, until: 0 }));
    S().syncTable("myCalls", { incoming: [], outgoing: stale, membership: null });
    flushSyncPublishes();
    expect(S().myCalls.outgoing).toEqual([]);
  });

  test("a stub ringing row stands in for the invite's round trip, then leaves", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    callManager.bindConvex({
      ...convex,
      mutation: async (fn: any, args: any) => {
        if (!getFunctionName(fn).endsWith("invite")) return convex.mutation(fn, args);
        await gate;
        return { results: [{ to_user: "them", busy: false, cooldown: false }] };
      },
    } as any);
    S().syncTable("myCalls", { incoming: [], outgoing: [], membership: null });
    const ringing = callManager.ringInto(ROOM, ["them"]);
    await settle();
    flushSyncPublishes();
    // MUTATION CHECK: drop the ringStubs(…, true) call in ringInto and this
    // reads an empty outgoing list while the mutation is in flight.
    expect(S().myCalls.outgoing).toMatchObject([{ room_key: ROOM, to_user: "them", status: "ringing" }]);
    expect(String(S().myCalls.outgoing[0]._id).startsWith("stub:")).toBe(true);
    // Cancel on a stub sends nothing: there is no invite to cancel yet.
    await callManager.cancelOutgoing(String(S().myCalls.outgoing[0]._id));
    expect(named("cancelInvite")).toHaveLength(0);
    release();
    await ringing;
    flushSyncPublishes();
    // Rung: the stub stands until the server's own list lands, a tick later.
    expect(S().myCalls.outgoing).toMatchObject([{ to_user: "them", status: "ringing" }]);
    S().syncTable("myCalls", { incoming: [], outgoing: [{ _id: "i1", room_key: ROOM, to_user: "them", to_name: "Them", status: "ringing" }], membership: null });
    flushSyncPublishes();
    expect(S().myCalls.outgoing.map((r: any) => String(r._id))).toEqual(["i1"]);
  });

  test("a server push with no row for the person keeps the stub; one with the row replaces it; an old stub is dropped", async () => {
    callManager.bindConvex({
      ...convex,
      mutation: async (fn: any, args: any) => {
        if (!getFunctionName(fn).endsWith("invite")) return convex.mutation(fn, args);
        await new Promise(() => {});
        return {};
      },
    } as any);
    S().syncTable("myCalls", { incoming: [], outgoing: [], membership: null });
    void callManager.ringInto(ROOM, ["them"]);
    await settle();
    flushSyncPublishes();
    expect(S().myCalls.outgoing.map((r: any) => r.to_user)).toEqual(["them"]);
    // My own seat write re-pushes getMyCalls before the invite exists.
    S().syncTable("myCalls", { incoming: [], outgoing: [], membership: { room_key: ROOM } });
    flushSyncPublishes();
    // MUTATION CHECK: take the merge off the myCalls registry entry and this
    // reads an empty list: the stub was replaced a tick before the row.
    expect(S().myCalls.outgoing.map((r: any) => r.to_user)).toEqual(["them"]);
    expect(S().myCalls.membership).toEqual({ room_key: ROOM });
    // The server lists them: the stub is gone, the row stands alone.
    S().syncTable("myCalls", { incoming: [], outgoing: [{ _id: "i1", room_key: ROOM, to_user: "them", to_name: "Them", status: "ringing" }], membership: null });
    flushSyncPublishes();
    expect(S().myCalls.outgoing.map((r: any) => String(r._id))).toEqual(["i1"]);
    // A stub past its clock never outlives a push.
    S().syncTable("myCalls", { incoming: [], outgoing: [{ _id: "stub:x:y", room_key: "x", to_user: "y", to_name: "Y", status: "ringing", created_at: 0, until: 1 }], membership: null });
    flushSyncPublishes();
    expect(S().myCalls.outgoing).toEqual([]);
  });

  test("a person the server did not ring loses the stub when the answer comes", async () => {
    callManager.bindConvex({
      ...convex,
      mutation: async (fn: any, args: any) => {
        if (!getFunctionName(fn).endsWith("invite")) return convex.mutation(fn, args);
        return { results: [{ to_user: "them", busy: false, cooldown: true }, { to_user: "other", busy: false, cooldown: false }] };
      },
    } as any);
    S().syncTable("myCalls", { incoming: [], outgoing: [], membership: null });
    await callManager.ringInto(ROOM, ["them", "other"]);
    flushSyncPublishes();
    expect(S().myCalls.outgoing.map((r: any) => r.to_user)).toEqual(["other"]);
  });

  test("startHuddle rings on the row before the join, not after it", async () => {
    let releaseToken!: () => void;
    const tokenGate = new Promise<void>((r) => (releaseToken = r));
    callManager.bindConvex({
      ...convex,
      action: async () => {
        await tokenGate;
        return { url: "wss://sfu.example", token: "tok" };
      },
    } as any);
    S().syncTable("myCalls", { incoming: [], outgoing: [], membership: null });
    const started = callManager.startHuddle({ roomKey: ROOM, toUserIds: ["them"] });
    await settle();
    flushSyncPublishes();
    // Still joining (the token has not come back), and the ring is already up.
    // MUTATION CHECK: move ringStubs(…, true) in startHuddleHere below the
    // join and this reads an empty outgoing list here.
    expect(S().call.phase).not.toBe("connected");
    expect(S().myCalls.outgoing).toMatchObject([{ room_key: ROOM, to_user: "them", status: "ringing" }]);
    releaseToken();
    await started;
    flushSyncPublishes();
    expect(S().call.phase).toBe("connected");
    expect(named("invite")).toHaveLength(1);
    // The harness answers the invite with no results: nobody rung, no stub left.
    expect(S().myCalls.outgoing).toEqual([]);
  });

  test("a re-stub after a slow join re-arms the stub's clock, so a push inside the invite's round trip keeps the ring", async () => {
    // The press stubs at once, and ringInto stubs again once the join lands.
    // A join can outlive the stub's clock (a permission prompt, a slow
    // handshake); the second stub must carry a fresh clock, or a seat push
    // landing during the invite's round trip drops the expired stub and the
    // face reads online, then ringing again when the row lands.
    const T0 = 1_700_000_000_000;
    let now = T0;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      let releaseToken!: () => void;
      const tokenGate = new Promise<void>((r) => (releaseToken = r));
      let releaseInvite!: () => void;
      const inviteGate = new Promise<void>((r) => (releaseInvite = r));
      callManager.bindConvex({
        ...convex,
        action: async () => {
          await tokenGate;
          return { url: "wss://sfu.example", token: "tok" };
        },
        mutation: async (fn: any, args: any) => {
          if (!getFunctionName(fn).endsWith("invite")) return convex.mutation(fn, args);
          mutations.push({ name: getFunctionName(fn), args });
          await inviteGate;
          return { results: [{ to_user: "them", busy: false, cooldown: false }] };
        },
      } as any);
      S().syncTable("myCalls", { incoming: [], outgoing: [], membership: null });
      const started = callManager.startHuddle({ roomKey: ROOM, toUserIds: ["them"] });
      await settle();
      flushSyncPublishes();
      expect(S().myCalls.outgoing).toMatchObject([{ to_user: "them", status: "ringing", until: T0 + RING_STUB_MS }]);
      // The join lands 20s in, past the first clock, and the invite goes out.
      now = T0 + 20_000;
      releaseToken();
      // The join has a timer or two in it after the token; wait on the clock.
      for (let i = 0; i < 200 && named("invite").length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(named("invite")).toHaveLength(1);
      flushSyncPublishes();
      // MUTATION CHECK: skip the re-stub for a person the list already shows
      // ringing (stub included) and the clock stays at the press's.
      expect(S().myCalls.outgoing).toHaveLength(1);
      expect(S().myCalls.outgoing).toMatchObject([{ to_user: "them", status: "ringing", until: now + RING_STUB_MS }]);
      // A push with no row for them, inside the invite's round trip: the
      // stub stands, because its clock is live.
      S().syncTable("myCalls", { incoming: [], outgoing: [], membership: { room_key: ROOM } });
      flushSyncPublishes();
      expect(S().myCalls.outgoing.map((r: any) => r.to_user)).toEqual(["them"]);
      releaseInvite();
      await started;
    } finally {
      Date.now = realNow;
    }
  });

  test("a person the server already lists as ringing gets no second row", async () => {
    S().syncTable("myCalls", { incoming: [], outgoing: [{ _id: "i1", room_key: ROOM, to_user: "them", to_name: "Them", status: "ringing" }], membership: null });
    await callManager.ringInto(ROOM, ["them"]);
    flushSyncPublishes();
    expect(S().myCalls.outgoing.map((r: any) => String(r._id))).toEqual(["i1"]);
  });
});

// ── the ring stops at the press ─────────────────────────────────────────────

describe("answering a ring stops it before the server answers", () => {
  const RING = { _id: "in1", room_key: ROOM, from_user: "them", from_name: "Them" };

  for (const [press, act] of [
    ["Join", () => callManager.acceptInvite("in1", ROOM)],
    ["Decline", () => callManager.declineInvite("in1")],
  ] as const) {
    test(`${press} takes the ring off the list at once and a stale push does not bring it back`, async () => {
      let answer!: () => void;
      const held = new Promise<void>((r) => (answer = r));
      callManager.bindConvex({
        ...convex,
        mutation: async (fn: any, args: any) => {
          if (getFunctionName(fn).endsWith("respondInvite")) await held;
          return convex.mutation(fn, args);
        },
      } as any);
      S().syncTable("myCalls", { incoming: [RING], outgoing: [], membership: null });
      const done = act();
      // The respondInvite round trip is still out: the card and the ring
      // sound read this list, so it must already be empty.
      expect(S().myCalls.incoming).toEqual([]);
      // MUTATION CHECK: take the incoming merge off the myCalls registry
      // entry and the push that still names the invite rings again.
      S().syncTable("myCalls", { incoming: [RING], outgoing: [], membership: null });
      expect(S().myCalls.incoming).toEqual([]);
      answer();
      await done;
      await settle();
    });
  }

  test("the check before answering holds the ring, and closing it lets the ring back", () => {
    S().syncTable("myCalls", { incoming: [RING], outgoing: [], membership: null });
    callManager.holdRing("in1");
    expect(S().myCalls.incoming).toEqual([]);
    S().syncTable("myCalls", { incoming: [RING], outgoing: [], membership: null });
    expect(S().myCalls.incoming).toEqual([]);
    callManager.releaseRing(RING);
    expect(S().myCalls.incoming.map((r: any) => r._id)).toEqual(["in1"]);
    S().syncTable("myCalls", { incoming: [RING], outgoing: [], membership: null });
    expect(S().myCalls.incoming.map((r: any) => r._id)).toEqual(["in1"]);
  });

  test("another ring still rings", () => {
    S().syncTable("myCalls", { incoming: [{ ...RING, _id: "in2" }], outgoing: [], membership: null });
    expect(S().myCalls.incoming.map((r: any) => r._id)).toEqual(["in2"]);
  });
});

// ── (d) a reconnect is still the call ───────────────────────────────────────

describe("a LiveKit reconnect is still the call", () => {
  test("the phase holds at connected through Reconnecting, and every reader of it holds too", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    expect(S().call.phase).toBe("connected");

    room().emit(RoomEvent.ConnectionStateChanged, ConnectionState.Reconnecting);

    // MUTATION CHECK: restore `setCall({ phase: "connecting" })` on
    // Reconnecting and all three of these flip, which is the off-then-on the
    // founder saw: the desktop says "not in a huddle", the knocks and the
    // auto-scribe watch lose their room, the dock paints "connecting".
    expect(S().call.phase).toBe("connected");
    expect(inHuddle(S())).toBe(true);
    const seatedRoomKey = S().call.phase === "connected" ? S().call.roomKey : null;
    expect(seatedRoomKey).toBe(ROOM);

    room().emit(RoomEvent.ConnectionStateChanged, ConnectionState.Connected);
    expect(S().call.phase).toBe("connected");
  });

  test("a heartbeat during the reconnect still re-takes a swept seat", async () => {
    // The recovery join is gated on `phase === "connected"`; a phase that
    // dipped to "connecting" for the reconnect would skip it and leave the
    // seat gone for good once the media came back.
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    room().emit(RoomEvent.ConnectionStateChanged, ConnectionState.Reconnecting);
    mutations = [];
    heartbeatAnswer = { ok: false };
    await callManager.heartbeatOnce(ROOM);
    expect(named("joinRoom")).toHaveLength(1);
  });
});

// ── (b) the seat goes before the scribe ─────────────────────────────────────

describe("hanging up frees the seat before the scribe's teardown", () => {
  test("leaveRoom is sent while stopScribe is still running", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    mutations = [];
    let resolve!: () => void;
    scribeStopping = { promise: new Promise<void>((r) => { resolve = r; }), resolve: () => resolve() };

    const leaving = callManager.leaveCall();
    await settle();

    // MUTATION CHECK: move the leaveRoom mutation back below `stopScribe` and
    // this reads 0: the seat survives the flush, so every teammate's roster
    // keeps our face for as long as our pipes take to close.
    expect(scribeStops).toBe(1);
    expect(named("leaveRoom")).toHaveLength(1);
    // End is a hang-up: the server stops a recording at once when the last
    // teammate hangs up, rather than holding it for a reload.
    expect(named("leaveRoom")[0].args).toEqual({ room_key: ROOM, hangup: true });
    // The call is over for the person while the flush still runs: the row
    // lets go on End, not seconds later when the pipes have closed.
    // MUTATION CHECK: move setCall({ phase: "idle" }) back below stopScribe
    // and this reads "connected".
    expect(S().call.phase).toBe("idle");
    expect(S().call.roomKey).toBeNull();

    scribeStopping.resolve();
    await leaving;
    expect(S().call.phase).toBe("idle");
  });

  test("a removal frees the seat without a hang-up", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    mutations = [];
    // Nobody pressed End: the server gives a recording the time a reload
    // takes to come back, rather than stopping it as a hang-up would.
    room().emit(RoomEvent.Disconnected, DisconnectReason.PARTICIPANT_REMOVED);
    await settle();
    expect(named("leaveRoom").map((c) => c.args)).toEqual([{ room_key: ROOM }]);
  });
});

// ── a dropped connection joins the room again ───────────────────────────────

describe("the media dropping under a person who never pressed End", () => {
  const waitFor = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 0));
  };

  test("rejoins the same room with the seat, the phase and the mute intact", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    await callManager.setMuted(false, { remember: false });
    const first = room();
    mutations = [];
    soundLog.length = 0;

    // The 2026-10-19 drop: LiveKit gave up, and the call used to end there.
    first.emit(RoomEvent.Disconnected, DisconnectReason.SIGNAL_CLOSE);
    expect(S().call.phase).toBe("connected");
    await waitFor(() => room() !== first && !S().call.reconnecting);

    // MUTATION CHECK: put `leaveCall(undefined, { hangup: false })` back in the
    // Disconnected handler and the seat goes: leaveRoom is sent, no new Room
    // is made and the phase reads idle.
    expect(named("leaveRoom")).toHaveLength(0);
    expect(room()).not.toBe(first);
    expect(room().state).toBe(ConnectionState.Connected);
    expect(named("joinRoom").map((c) => c.args.room_key)).toEqual([ROOM]);
    expect(S().call).toMatchObject({ phase: "connected", roomKey: ROOM, muted: false, reconnecting: false });
    // A rejoin is not an arrival: no join chime, no leave chime.
    expect(soundLog).toEqual([]);
  });

  test("keeps trying while the SFU is unreachable, and End stops it", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    const first = room();
    let mints = 0;
    callManager.bindConvex({
      ...convex,
      action: async () => {
        mints++;
        throw new Error("network");
      },
    } as any);
    mutations = [];

    first.emit(RoomEvent.Disconnected);
    await waitFor(() => mints >= 2);
    expect(S().call).toMatchObject({ phase: "connected", roomKey: ROOM, reconnecting: true });
    // Each attempt re-takes the seat, so the lease never lapses under it.
    expect(named("joinRoom").length).toBeGreaterThanOrEqual(1);
    expect(named("leaveRoom")).toHaveLength(0);

    await callManager.leaveCall();
    const after = mints;
    await new Promise((r) => setTimeout(r, 2_500));
    expect(mints).toBe(after);
    expect(S().call).toMatchObject({ phase: "idle", roomKey: null, reconnecting: false });
  });

  test("a handoff to another window of mine is still not a rejoin", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    const first = room();
    mutations = [];
    // Popping out marks this window as one the call leaves.
    callManager.setCallOutlivesWindow(true);
    first.emit(RoomEvent.Disconnected, DisconnectReason.DUPLICATE_IDENTITY);
    await settle();
    expect(room()).toBe(first);
    expect(named("joinRoom")).toHaveLength(0);
    expect(named("leaveRoom")).toHaveLength(0);
    expect(S().call.phase).toBe("idle");
    expect(S().call.onOtherDevice ?? null).toBeNull();
  });

  // ct-108512: the same person joining on another computer evicts this one
  // under the shared identity. Nothing here started it, so this client holds
  // no call afterwards, frees nothing (the shared seat is the other device's
  // now) and remembers where the call went; a join here takes it back.
  test("another device of mine taking the room leaves nothing held here, and Move here takes it back", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    await callManager.setCamera(true);
    const first = room();
    mutations = [];
    first.emit(RoomEvent.Disconnected, DisconnectReason.DUPLICATE_IDENTITY);
    await settle();
    expect(named("joinRoom")).toHaveLength(0);
    expect(named("leaveRoom")).toHaveLength(0);
    expect(S().call).toMatchObject({ phase: "idle", roomKey: null, camera: false });
    expect(S().call.onOtherDevice).toMatchObject({ roomKey: ROOM });

    await callManager.joinCall(ROOM, { intent: "deliberate" });
    expect(named("joinRoom").map((c) => c.args.room_key)).toEqual([ROOM]);
    expect(S().call).toMatchObject({ phase: "connected", roomKey: ROOM, onOtherDevice: null });
  });

  test("LiveKit's own retries show as reconnecting without leaving the call", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    room().emit(RoomEvent.ConnectionStateChanged, ConnectionState.Reconnecting);
    expect(S().call).toMatchObject({ phase: "connected", reconnecting: true });
    room().emit(RoomEvent.ConnectionStateChanged, ConnectionState.Connected);
    expect(S().call).toMatchObject({ phase: "connected", reconnecting: false });
  });
});

// ── (c) the re-taken seat keeps its stamp ───────────────────────────────────

describe("a seat re-taken after a sweep keeps its walkie stamp", () => {
  test("the recovery join re-sends walkie_join for a seat that was stamped", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate", walkieJoin: true });
    expect(named("joinRoom")[0].args.walkie_join).toBe(true);
    mutations = [];

    heartbeatAnswer = { ok: false };
    await callManager.heartbeatOnce(ROOM);

    // MUTATION CHECK: drop `walkieJoinedSeat` from controlJoin and the
    // re-take lands unstamped: to every third party the conversation reads
    // as a burst that ended, and the far side's surface falls back to the
    // strip.
    const retake = named("joinRoom");
    expect(retake).toHaveLength(1);
    expect(retake[0].args.walkie_join).toBe(true);
  });

  test("a seat that was never stamped is re-taken unstamped", async () => {
    // The stamp is intent, recorded rather than inferred: a recovery must
    // not invent one for an auto-listen seat.
    await callManager.joinCall(ROOM, { intent: "listen" });
    expect(named("joinRoom")[0].args.walkie_join).toBeUndefined();
    mutations = [];
    heartbeatAnswer = { ok: false };
    await callManager.heartbeatOnce(ROOM);
    expect(named("joinRoom")[0].args.walkie_join).toBeUndefined();
  });

  test("the stamp ends with the seat: the next join into the same room starts clean", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate", walkieJoin: true });
    await callManager.leaveCall();
    mutations = [];
    await callManager.joinCall(ROOM, { intent: "listen" });
    expect(named("joinRoom")[0].args.walkie_join).toBeUndefined();
  });
});

// ── (g) the chime follows the roster ────────────────────────────────────────

describe("the join chime follows the roster, not the SFU", () => {
  const peer = (identity: string) => ({ identity, name: identity, metadata: undefined, getTrackPublication: () => undefined, trackPublications: new Map() });

  test("a peer whose seat already landed chimes at once", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    soundLog.length = 0;
    occupancy([{ user_id: "me" }, { user_id: "them" }]);
    room().emit(RoomEvent.ParticipantConnected, peer("them"));
    expect(soundLog).toEqual(["join"]);
  });

  test("a peer whose media beats their row chimes when the row lands, once", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    soundLog.length = 0;
    room().emit(RoomEvent.ParticipantConnected, peer("them"));
    expect(soundLog).toEqual([]);
    occupancy([{ user_id: "me" }, { user_id: "them" }]);
    expect(soundLog).toEqual(["join"]);
    // A later roster push for the same seat is not a second arrival.
    occupancy([{ user_id: "me" }, { user_id: "them", walkie_joined_at: 1 }]);
    expect(soundLog).toEqual(["join"]);
  });

  test("a prewarm peer arrives and leaves in silence", async () => {
    // MUTATION CHECK: chime on ParticipantConnected unconditionally and the
    // first expectation reads ["join"]: a teammate who opened this DM, or
    // rested on a face, is announced as having walked in.
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    soundLog.length = 0;
    room().emit(RoomEvent.ParticipantConnected, peer("hoverer"));
    // Some other roster movement meanwhile must not be read as their seat.
    occupancy([{ user_id: "me" }, { user_id: "them" }]);
    room().emit(RoomEvent.ParticipantDisconnected, peer("hoverer"));
    expect(soundLog).toEqual([]);
  });

  test("a seated peer leaving still chimes out", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    occupancy([{ user_id: "me" }, { user_id: "them" }]);
    soundLog.length = 0;
    room().emit(RoomEvent.ParticipantConnected, peer("them"));
    room().emit(RoomEvent.ParticipantDisconnected, peer("them"));
    expect(soundLog).toEqual(["join", "leave"]);
  });
});

// ── (e) the linger draws ────────────────────────────────────────────────────

describe("the walkie's own linger is drawn, not hidden", () => {
  const status = (over: Record<string, unknown>) => ({
    sending: null,
    incoming: null,
    liveRoom: null,
    unavailable: null,
    canReply: false,
    asr: "live",
    error: null,
    ...over,
  }) as any;

  test("my seat lingering after Stop is still the walkie's surface", () => {
    // MUTATION CHECK: restore the `return "none"` for a quiet own seat and
    // the first expectation reads "none": the surface vanishes at Stop and
    // returns as a call when the far side's join lands, off then on.
    const linger = status({ liveRoom: { key: ROOM, mode: "burst", since: 1 } });
    const seated = { roomKey: ROOM, phase: "connected" };
    expect(callDockSurface(linger, seated, { expanded: false })).toBe("walkie");
    expect(callDockSurface(linger, seated, { expanded: true })).toBe("walkie");
    // Once the seat is released nothing is held, and nothing draws.
    expect(callDockSurface(status({}), { roomKey: null, phase: "idle" }, { expanded: false })).toBe("none");
  });
});

// A DESKTOP HUDDLE LIVES IN THE CALL PANEL, and the panel takes the seat over
// from the window that joined (takeOverCall). That window joined on purpose;
// the panel taking its seat must count it the same way, or every huddle that
// pops out holds its auto-scribe forever (ct-106985, cl-270: twelve minutes
// untranscribed until somebody pressed Transcribe).
const { decideAutoScribe } = await import("../calls/autoScribe");
const { isDeliberateRoom } = await import("../calls/deliberateRoom");
describe("a call handed to another window of mine still transcribes itself", () => {
  const verdict = () =>
    decideAutoScribe({
      roomKey: ROOM,
      connected: true,
      deliberate: isDeliberateRoom(ROOM),
      transcribeOff: false,
      rosterIds: ["me", "them"],
      meId: "me",
      live: null,
      scribeActive: false,
    });

  test("the window taking the call over counts it as joined on purpose", async () => {
    await callManager.takeOverCall({ roomKey: ROOM, mic: true, camera: false });
    expect(S().call).toMatchObject({ phase: "connected", roomKey: ROOM });
    // MUTATION CHECK: drop `{ handoff: true }` from takeOverCall's join and
    // this reads false, and the verdict below is "hold".
    expect(isDeliberateRoom(ROOM)).toBe(true);
    expect(verdict()).toBe("start");
  });

  test("the handoff keeps the background join's media rules: the carried mute, no ring answered", async () => {
    await callManager.takeOverCall({ roomKey: ROOM, mic: true, camera: false });
    const join = named("joinRoom").at(-1)!;
    expect(join.args.muted).toBe(false);
    expect(join.args.deliberate).toBeUndefined();
  });

  test("a join nobody pressed for, which no window handed over, still never scribes", async () => {
    await callManager.joinCall(ROOM);
    expect(isDeliberateRoom(ROOM)).toBe(false);
    expect(verdict()).toBe("hold");
  });
});

// ── a join on a bad connection (ct-116786) ──────────────────────────────────

describe("a join whose connection drops is asked again", () => {
  const lostInFlight = () => new Error("[CONVEX A(calls:mintAccessToken)] Connection lost while action was in flight");
  const until = async (ok: () => boolean, ms = 4_000) => {
    for (const end = Date.now() + ms; !ok() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
    expect(ok()).toBe(true);
  };

  test("a token request lost with the socket is sent again, and the join lands", async () => {
    let asks = 0;
    callManager.bindConvex({
      ...convex,
      action: async () => {
        if (++asks < 3) throw lostInFlight();
        return { url: "wss://sfu.example", token: "tok" };
      },
    } as any);
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    expect(S().call).toMatchObject({ phase: "connected", roomKey: ROOM });
    expect(asks).toBe(3);
    // One seat, asked for once.
    expect(named("joinRoom")).toHaveLength(1);
    expect(named("leaveRoom")).toHaveLength(0);
  });

  test("a handshake that fails is tried again, though LiveKit reports it as a disconnect", async () => {
    const real = FakeRoom.prototype.connect;
    let tries = 0;
    FakeRoom.prototype.connect = async function (this: FakeRoom) {
      if (++tries === 1) {
        this.emit(RoomEvent.Disconnected, undefined);
        throw realLivekit.ConnectionError.serverUnreachable("could not establish signal connection");
      }
      return real.call(this);
    };
    try {
      await callManager.joinCall(ROOM, { intent: "deliberate" });
      expect(tries).toBe(2);
      expect(S().call).toMatchObject({ phase: "connected", roomKey: ROOM });
      expect(S().call.reconnecting).toBeFalsy();
    } finally {
      FakeRoom.prototype.connect = real;
    }
  });

  test("a refusal is an answer: asked once, and the seat is freed", async () => {
    let asks = 0;
    callManager.bindConvex({ ...convex, action: async () => { asks++; throw new Error("Not authorized for this room"); } } as any);
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    expect(asks).toBe(1);
    expect(S().call.phase).toBe("error");
    expect(named("leaveRoom")).toHaveLength(1);
  });

  test("leaving stops the retries", async () => {
    let asks = 0;
    callManager.bindConvex({ ...convex, action: async () => { asks++; throw lostInFlight(); } } as any);
    const joining = callManager.joinCall(ROOM, { intent: "deliberate" });
    await settle();
    await callManager.leaveCall();
    await joining;
    const after = asks;
    await new Promise((r) => setTimeout(r, 700));
    expect(asks).toBe(after);
    expect(S().call.phase).toBe("idle");
  });

  test("a join that waits on a dead connection says so after a few seconds, and stops saying so when it lands", async () => {
    let answer!: (v: unknown) => void;
    callManager.bindConvex({ ...convex, action: () => new Promise((r) => (answer = r)) } as any);
    const joining = callManager.joinCall(ROOM, { intent: "deliberate" });
    await settle();
    expect(S().call.stalled).toBeFalsy();
    await until(() => !!S().call.stalled, callManager.JOIN_STALLED_MS + 1_500);
    expect(S().call.phase).toBe("connecting");
    answer({ url: "wss://sfu.example", token: "tok" });
    await joining;
    expect(S().call).toMatchObject({ phase: "connected", stalled: false });
  }, 10_000);
});
