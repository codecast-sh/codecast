import assert from "node:assert/strict";
import { mock } from "bun:test";
import * as realLivekit from "livekit-client";

process.exitCode = 1;
globalThis.__DEV__ = false;

const { RoomEvent, ConnectionError } = realLivekit;
let failures = 0;
let tries = 0;
class Room {
  handlers = new Map();
  remoteParticipants = new Map();
  localParticipant = { identity: "me", setMicrophoneEnabled: async () => {}, getTrackPublication: () => undefined };
  on(event, cb) { this.handlers.set(event, [...(this.handlers.get(event) ?? []), cb]); return this; }
  off() { return this; }
  emit(event, ...args) { for (const cb of this.handlers.get(event) ?? []) cb(...args); }
  removeAllListeners() { this.handlers.clear(); }
  async disconnect() {}
  // As LiveKit does it: a failed handshake emits Disconnected, then rejects.
  async connect() {
    tries++;
    if (failures-- > 0) {
      this.emit(RoomEvent.Disconnected);
      throw ConnectionError.serverUnreachable("could not establish signal connection");
    }
  }
}
mock.module("livekit-client", () => ({ ...realLivekit, Room }));
mock.module("../livekitNative", () => ({
  getLivekit: () => ({ AudioSession: { startAudioSession: async () => {}, stopAudioSession: async () => {} } }),
  ensureLivekitGlobals: () => true,
  callsNativeAvailable: () => true,
}));
const sent = [];
let refuse = false;
const { getFunctionName } = await import("convex/server");
mock.module("../../convex", () => ({ convex: {
  mutation: async (fn, args) => { sent.push([getFunctionName(fn), args]); return {}; },
  action: async () => { if (refuse) throw new Error("Server Error"); return { url: "wss://sfu.example", token: "tok" }; },
  query: async () => ({}),
} }));

const { getCallSnapshot, joinCall, leaveCall, retryJoin, startHuddle } = await import("../callManager");

// A handshake that fails is tried again and the join lands.
failures = 1;
await joinCall("channel:c1");
assert.equal(tries, 2);
assert.equal(getCallSnapshot().phase, "connected");
assert.equal(getCallSnapshot().roomKey, "channel:c1");
await leaveCall();

// A start that fails says so, and Try again rings who it was for.
refuse = true;
sent.length = 0;
await startHuddle({ roomKey: "channel:c1", toUserIds: ["them"], anchorTitle: "#team", ringChannel: true });
assert.equal(getCallSnapshot().phase, "error");
assert.ok(getCallSnapshot().error);
assert.ok(!sent.some(([name]) => name.endsWith("invite")));
refuse = false;
await retryJoin("channel:c1");
assert.equal(getCallSnapshot().phase, "connected");
const invite = sent.find(([name]) => name.endsWith("invite"));
assert.deepEqual(invite[1].to_users, ["them"]);
assert.equal(invite[1].ring_channel, true);
await leaveCall();
process.exit(0);
