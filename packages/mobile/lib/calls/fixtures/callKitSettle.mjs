import assert from "node:assert/strict";
import { mock } from "bun:test";

process.exitCode = 1;
globalThis.__DEV__ = false;

// A hand-driven clock: the ring's settle grace is real time on device.
let now = 1_000_000;
Date.now = () => now;
let timers = [];
globalThis.setTimeout = (fn, ms) => {
  const t = { fn, at: now + (ms ?? 0) };
  timers.push(t);
  return t;
};
globalThis.clearTimeout = (t) => {
  timers = timers.filter((x) => x !== t);
};
async function advance(ms) {
  now += ms;
  const due = timers.filter((t) => t.at <= now);
  timers = timers.filter((t) => t.at > now);
  for (const t of due) t.fn();
  await flush();
}
const flush = () => new Promise((r) => setImmediate(r));

const listeners = {};
const ended = [];
mock.module("react-native", () => ({ AppState: {} }));
mock.module("expo-callkit-telecom", () => {
  const on = (name) => (fn) => {
    listeners[name] = fn;
    return { remove() {} };
  };
  return {
    addCallSessionAddedListener: on("sessionAdded"),
    addCallSessionUpdatedListener: on("sessionUpdated"),
    addCallSessionRemovedListener: on("sessionRemoved"),
    addCallAnsweredListener: on("answered"),
    addCallEndedListener: on("ended"),
    addReportedCallEndedListener: on("reportedEnded"),
    addIncomingCallReportedListener: on("incomingReported"),
    addSetMutedActionListener: on("setMuted"),
    addVoIPPushTokenUpdatedListener: on("voipToken"),
    getActiveCallSession: async () => null,
    getVoIPPushToken: () => null,
    reportCallEnded: async (id, reason) => void ended.push({ id, reason }),
  };
});
mock.module("../../optionalNative", () => ({ nativeModulePresent: () => true }));
mock.module("../../analytics", () => ({ captureError: () => {} }));
// The bridge asks which server a ring is for (lib/calls/callServer): these
// rings carry no stamp, so they are the current server's.
mock.module("../../serverConfig", () => ({
  BOOT_SERVER: { convexUrl: "https://convex.codecast.sh", custom: false },
  DEFAULT_CONVEX_URL: "https://convex.codecast.sh",
  readServerList: () => ({ defaultNs: "", servers: [] }),
}));
mock.module("../../undoBar", () => ({ showNotice: () => {} }));
mock.module("../callManager", () => ({
  acceptInvite: async () => {},
  declineInvite: async () => {},
  getCallSnapshot: () => ({ phase: "idle", muted: true }),
  joinCall: async () => {},
  leaveCall: async () => {},
  setMuted: async () => {},
  subscribeCall: () => () => {},
}));

// calls.ringLive as the server would push it: one watch per ring, keyed by the
// invite id, with the live value set by the test.
const live = new Map();
const watching = new Map();
let watches = 0;
// Convex's socket manager, as lib/socketNudge reaches it.
const socket = { state: "ready" };
const reconnects = [];
const webSocketManager = {
  socket,
  closeAndReconnect: (reason) => void reconnects.push(reason),
  tryReconnectImmediately: () => {},
};
// calls.ringLive over plain HTTPS, beside the socket: what the server says now,
// or a request that never comes back.
const https = new Map();
let httpsReads = 0;
mock.module("convex/browser", () => ({
  ConvexHttpClient: class {
    query(_fn, args) {
      httpsReads++;
      const v = https.get(args.invite_id);
      if (v === "hang") return new Promise(() => {});
      return v === undefined ? Promise.reject(new Error("offline")) : Promise.resolve(v);
    }
  },
}));
mock.module("../../convex", () => ({
  CONVEX_URL: "https://convex.codecast.sh",
  convex: {
    sync: { webSocketManager },
    mutation: async () => {},
    watchQuery: (_fn, args) => {
      watches++;
      let stopped = false;
      return {
        // Convex drops an unsubscribed query, so a stopped watch reads undefined.
        localQueryResult: () => (stopped ? undefined : live.get(args.invite_id)),
        onUpdate: (fn) => {
          watching.set(args.invite_id, fn);
          return () => {
            stopped = true;
            watching.delete(args.invite_id);
          };
        },
      };
    },
  },
}));
const push = async (inviteId, value) => {
  live.set(inviteId, value);
  watching.get(inviteId)?.();
  await flush();
};

// Never signed in: a VoIP push woke the app on a locked phone, where the
// keychain holding the session cannot be read.
const { startCallKitBridge } = await import("../callKit");
startCallKitBridge();

const ring = async (ckId, inviteId) => {
  listeners.sessionAdded({
    session: {
      id: ckId,
      origin: "incoming",
      incomingCallEvent: { serverCallId: inviteId, metadata: { type: "huddle_ring", invite_id: inviteId, room_key: "dm:a:b" } },
    },
  });
  await flush();
};

// 1. Answered on the desktop while the phone is signed out: the ring ends on
// the update that says so, and its watch stops.
await ring("ck1", "inv1");
await push("inv1", true);
assert.deepEqual(ended, []);
await push("inv1", false);
assert.deepEqual(ended, [{ id: "ck1", reason: "remoteEnded" }]);
assert.equal(watching.size, 0, "the watch stops with the ring");

// 2. Already settled by the time the phone looks: ends on the first read.
ended.length = 0;
live.set("inv2", false);
await ring("ck2", "inv2");
assert.deepEqual(ended, [{ id: "ck2", reason: "remoteEnded" }]);

// 3. No answer from the server yet: nothing ends the ring, however long.
ended.length = 0;
await ring("ck3", "inv3");
await advance(60_000);
assert.deepEqual(ended, []);

// 4. Answered on the phone: a later settle (the invite is now "accepted")
// must not end the call the person is on.
listeners.answered({ id: "ck3", requestId: "r3" });
await flush();
await push("inv3", false);
assert.deepEqual(ended, []);

// 5. The same session reported twice (cold start read + listener) watches once.
await ring("ck4", "inv4");
await ring("ck4", "inv4");
assert.equal(watches, 4, "one watch per ring");

// 6. Woken from suspension onto a socket iOS killed that still says "ready":
// the ring's watch never answers, so the socket is replaced inside the proof
// window rather than after Convex's own 60 s, and the settle then lands.
await advance(10_000); // case 5's unanswered ring runs its own proof first
ended.length = 0;
reconnects.length = 0;
await ring("ck6", "inv6");
await advance(4_000);
assert.deepEqual(reconnects, []);
await advance(1_500);
assert.deepEqual(reconnects, ["InactiveServer"], "a silent socket is replaced");
await push("inv6", false);
assert.deepEqual(ended, [{ id: "ck6", reason: "remoteEnded" }]);

// 7. A live socket answers the watch: it is left alone.
reconnects.length = 0;
live.set("inv7", true);
await ring("ck7", "inv7");
await advance(10_000);
assert.deepEqual(reconnects, [], "a socket that answered is kept");

// 8. A ring settled inside the proof window keeps a healthy socket, though
// its stopped watch now reads undefined.
reconnects.length = 0;
await ring("ck8", "inv8");
await push("inv8", false);
await advance(6_000);
assert.deepEqual(reconnects, [], "a ring settled elsewhere keeps the socket");

// 9. Picked up on the phone before the server answered: the join runs over
// this socket, so it is not torn down under it.
await ring("ck9", "inv9");
listeners.answered({ id: "ck9", requestId: "r9" });
await flush();
await advance(6_000);
assert.deepEqual(reconnects, [], "a ring answered on the phone keeps the socket");

// 10. The socket is held by sign-in (paused, or stopped for a token refresh), so
// the watch hears nothing and nothing replaces the socket: the HTTPS read still
// ends the ring within seconds of the answer on web.
for (const state of ["ready", "stopped", "connecting"]) {
  ended.length = 0;
  socket.state = state;
  const id = `inv10-${state}`;
  https.set(id, true);
  await ring(`ck10-${state}`, id);
  await advance(2_000);
  await advance(2_000);
  assert.deepEqual(ended, [], "still ringing everywhere: the phone keeps ringing");
  https.set(id, false);
  await advance(2_000);
  assert.deepEqual(ended, [{ id: `ck10-${state}`, reason: "remoteEnded" }], `ends with the socket ${state}`);
  const reads = httpsReads;
  for (let i = 0; i < 5; i++) await advance(2_000);
  assert.equal(httpsReads, reads, "reads stop with the ring");
}
socket.state = "ready";

// 11. A request that never returns does not stop the next one.
ended.length = 0;
https.set("inv11", "hang");
await ring("ck11", "inv11");
https.set("inv11", false);
for (let i = 0; i < 4; i++) await advance(2_000);
assert.deepEqual(ended, [{ id: "ck11", reason: "remoteEnded" }]);

// 12. Answered on the phone: a read already in flight must not end the call.
ended.length = 0;
https.set("inv12", true);
await ring("ck12", "inv12");
https.set("inv12", false);
listeners.answered({ id: "ck12", requestId: "r12" });
for (let i = 0; i < 4; i++) await advance(2_000);
assert.deepEqual(ended, []);

process.exitCode = 0;
console.log("callKit settle: ok");
