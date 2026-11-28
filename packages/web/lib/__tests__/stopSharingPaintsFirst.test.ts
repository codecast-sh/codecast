import { replaceGlobals } from "../../test-helpers/globals";
// STOP SHARING SHOWS ITS END BEFORE LIVEKIT TEARS THE SHARE DOWN (ct-103152).
//
// A replay caught a press of Stop sharing followed by a 747 ms long frame,
// 620 ms of it inside the click handler: the stage kept showing the share
// as live for most of a second. The press ran LiveKit's unpublish inside
// the click: `setScreenShareEnabled(false)` stops the capture track, removes
// the sender and emits LocalTrackUnpublished, whose listener rebuilds the
// tiles and writes the call state again, all before the browser can paint.
//
// What is pinned: within the click's own task (its synchronous run plus the
// microtasks React commits in), the call reads "not sharing" and your own
// screen tile is gone, and LiveKit's unpublish has NOT run yet. A beat later
// the unpublish does run, so the capture really stops.

import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { RoomEvent, Track, ConnectionState } from "livekit-client";
import { useInboxStore } from "../../store/inboxStore";

const realLivekit = { ...(await import("livekit-client")) };
afterAll(() => {
  mock.module("livekit-client", () => realLivekit);
});

/** What LiveKit's own setScreenShareEnabled(false) does before its first
 *  await (livekit-client 2.x unpublishTrack): stop the capture track, drop
 *  the publication, emit LocalTrackUnpublished. */
const unpublishLog: Array<{ on: boolean }> = [];

function makeLocalParticipant(room: FakeRoom) {
  const lp: any = Object.create(realLivekit.LocalParticipant.prototype);
  const own = {
    identity: "me",
    name: "Me",
    metadata: undefined as string | undefined,
    screenPub: null as any,
    setMicrophoneEnabled: async () => {},
    setCameraEnabled: async () => undefined,
    publishTrack: async (t: any) => ({ muted: false, track: t, mute: async () => {} }),
    getTrackPublication: (source: string) => (source === Track.Source.ScreenShare ? lp.screenPub ?? undefined : undefined),
    setScreenShareEnabled: async (on: boolean) => {
      unpublishLog.push({ on });
      if (!on && lp.screenPub) {
        const pub = lp.screenPub;
        pub.track.stop();
        lp.screenPub = null;
        room.emit(RoomEvent.LocalTrackUnpublished, pub, lp);
        await Promise.resolve(); // negotiate
      }
      return undefined;
    },
  };
  for (const [k, v] of Object.entries(own)) {
    Object.defineProperty(lp, k, { value: v, writable: true, configurable: true, enumerable: true });
  }
  return lp;
}

class FakeRoom {
  static made: FakeRoom[] = [];
  state: ConnectionState = ConnectionState.Disconnected;
  private handlers = new Map<string, Array<(...args: any[]) => void>>();
  remoteParticipants = new Map<string, any>();
  localParticipant: any;
  constructor() {
    this.localParticipant = makeLocalParticipant(this);
    FakeRoom.made.push(this);
  }
  on(event: string, cb: (...args: any[]) => void) {
    const list = this.handlers.get(event) ?? [];
    list.push(cb);
    this.handlers.set(event, list);
    return this;
  }
  off() {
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

const callManager = await import("../calls/callManager");
const { isOwnScreen } = await import("../calls/callMedia");

const restoreGlobals = replaceGlobals({
  document: {
    createElement: () => ({ style: {}, dataset: {} as any, appendChild() {}, remove() {} }),
    body: { appendChild() {} },
  },
});
afterAll(restoreGlobals);

const convex = {
  mutation: async (fn: any, args: any) => {
    const name = getFunctionName(fn);
    if (name.endsWith("heartbeat")) return { ok: true };
    return { room_key: args?.room_key };
  },
  action: async () => ({ url: "wss://sfu.example", token: "tok" }),
  query: async () => ({}),
};

const ROOM = "dm:me:them";
const S = () => useInboxStore.getState();
const room = () => FakeRoom.made[FakeRoom.made.length - 1];

/** The microtasks that run at the end of the click's task, before any frame:
 *  React's discrete-event commit is one of them. */
const drainMicrotasks = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
const nextTask = () => new Promise<void>((r) => setTimeout(r, 50));

beforeEach(() => {
  FakeRoom.made = [];
  unpublishLog.length = 0;
  S().setCallState({ phase: "idle", roomKey: null, muted: true, error: null, speaking: [], sharing: false });
  callManager.bindConvex(convex);
});

afterEach(async () => {
  await callManager.leaveCall();
});

describe("Stop sharing", () => {
  test("shows the share ended within the click's task; LiveKit's unpublish runs after", async () => {
    await callManager.joinCall(ROOM, { intent: "deliberate" });
    expect(S().call.phase).toBe("connected");

    // Your own share is live: a published screen track and the stage's tile.
    const stopped: string[] = [];
    const r = room();
    r.localParticipant.screenPub = {
      source: Track.Source.ScreenShare,
      trackSid: "TR_screen",
      track: { sid: "TR_screen", stop: () => void stopped.push("TR_screen") },
    };
    S().setCallState({ sharing: true });
    r.emit(RoomEvent.LocalTrackPublished, r.localParticipant.screenPub, r.localParticipant);
    expect(callManager.getCallTiles().some(isOwnScreen)).toBe(true);

    // The press, and the rest of its task.
    const stopping = callManager.setScreenShare(false);
    await drainMicrotasks();

    // The first frame after the press can already show the share ended.
    expect(S().call.sharing).toBe(false);
    expect(callManager.getCallTiles().some(isOwnScreen)).toBe(false);
    // ...and the click did not pay for LiveKit's teardown to get there.
    // MUTATION CHECK: on the base, setScreenShare calls
    // setScreenShareEnabled(false) before its first await, so the track stop,
    // the sender removal and the LocalTrackUnpublished re-render all run in
    // the click handler, and this reads 1.
    expect(unpublishLog).toHaveLength(0);
    expect(stopped).toEqual([]);

    // A beat later the capture really stops.
    await nextTask();
    await stopping;
    expect(unpublishLog).toEqual([{ on: false }]);
    expect(stopped).toEqual(["TR_screen"]);
    expect(S().call.sharing).toBe(false);
    expect(callManager.getCallTiles().some(isOwnScreen)).toBe(false);
  });
});
