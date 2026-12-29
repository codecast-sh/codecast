import assert from "node:assert/strict";
import { mock } from "bun:test";

process.exitCode = 1;
globalThis.__DEV__ = false;

const flush = () => new Promise((r) => setImmediate(r));

const listeners = {};
const ended = [];
const failed = [];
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
    failIncomingCallConnected: async (id) => void failed.push(id),
    fulfillIncomingCallConnected: async () => {},
  };
});
mock.module("../../optionalNative", () => ({ nativeModulePresent: () => true }));
mock.module("../../analytics", () => ({ captureError: () => {} }));
const accepted = [];
const declined = [];
mock.module("../callManager", () => ({
  acceptInvite: async (invite) => void accepted.push(invite),
  declineInvite: async (invite) => void declined.push(invite),
  getCallSnapshot: () => ({ phase: "connected", muted: true }),
  joinCall: async () => {},
  leaveCall: async () => {},
  setMuted: async () => {},
  subscribeCall: () => () => {},
}));
const notices = [];
mock.module("../../undoBar", () => ({ showNotice: (text) => void notices.push(text) }));

// The servers this phone knows: the app is on A.
const A = "https://a.example.com";
const B = "https://b.example.com";
let list;
const setList = (servers, defaultStamp = "convex.codecast.sh") => { list = { defaultNs: "default", defaultStamp, servers }; };
const stamped = () => setList([{ url: A, webOrigin: null, ns: "a", stamp: "internal.a.test" }, { url: B, webOrigin: null, ns: "b", stamp: "internal.b.test" }]);
stamped();
mock.module("../../serverConfig", () => ({
  BOOT_SERVER: { convexUrl: A, custom: true },
  DEFAULT_CONVEX_URL: "https://convex.codecast.sh",
  readServerList: () => list,
}));
let refreshes = 0;
let learn = null;
mock.module("../../serverSwitch", () => ({ refreshServerStamps: async () => { refreshes++; learn?.(); } }));

// calls.ringLive: every watch is one request to the server the app is on.
const watching = new Map();
let watches = 0;
let httpsReads = 0;
const mutations = [];
// Both ways the bridge asks calls.ringLive are requests to the server the app is on.
mock.module("convex/browser", () => ({
  ConvexHttpClient: class {
    query() {
      httpsReads++;
      return new Promise(() => {});
    }
  },
}));
mock.module("../../convex", () => ({
  CONVEX_URL: "https://convex.codecast.sh",
  convex: {
    sync: { webSocketManager: { socket: { state: "ready" }, closeAndReconnect: () => {}, tryReconnectImmediately: () => {} } },
    mutation: async (...args) => void mutations.push(args),
    watchQuery: (_fn, args) => {
      watches++;
      return {
        localQueryResult: () => true,
        onUpdate: (fn) => {
          watching.set(args.invite_id, fn);
          return () => watching.delete(args.invite_id);
        },
      };
    },
  },
}));

const { startCallKitBridge, notifyCallKitAuth } = await import("../callKit");
startCallKitBridge();
notifyCallKitAuth(true);

const ring = async (ckId, inviteId, server) => {
  listeners.sessionAdded({
    session: {
      id: ckId,
      origin: "incoming",
      incomingCallEvent: { serverCallId: inviteId, metadata: { type: "huddle_ring", invite_id: inviteId, room_key: "dm:a:b", ...(server ? { server } : {}) } },
    },
  });
  await flush();
};
const answer = async (ckId) => {
  listeners.answered({ id: ckId, requestId: `r-${ckId}` });
  await flush();
  await flush();
};
const reset = () => {
  ended.length = 0; failed.length = 0; accepted.length = 0; declined.length = 0; notices.length = 0; mutations.length = 0;
  watches = 0; refreshes = 0; learn = null;
};

// 1. Another known server's call: ended before anything goes to a server, the
// server named, and answering it (a race with the system UI) runs nothing.
await ring("ck1", "inv1", "internal.b.test");
assert.equal(watches, 0, "no ringLive watch for another server's ring");
assert.equal(httpsReads, 0, "no ringLive read for another server's ring");
assert.deepEqual(ended, [{ id: "ck1", reason: "unanswered" }]);
assert.deepEqual(notices, ["Call from b.example.com. Switch to that server to answer"]);
await answer("ck1");
assert.deepEqual(accepted, [], "never answered on the wrong server");
assert.deepEqual(mutations, []);

// 2. A stamp no server owns, with every stamp reported: ended, named by the stamp.
reset();
await ring("ck2", "inv2", "stranger.example.org");
assert.equal(watches, 0);
assert.deepEqual(ended, [{ id: "ck2", reason: "unanswered" }]);
assert.deepEqual(notices, ["Call from stranger.example.org. Switch to that server to answer"]);
assert.equal(refreshes, 0, "nothing to ask when every server has reported");

// 3. This server's call (matched on the stamp it reported): watched and answered here.
reset();
await ring("ck3", "inv3", "internal.a.test");
assert.equal(watches, 1);
assert.deepEqual(ended, []);
await answer("ck3");
assert.deepEqual(accepted, ["inv3"]);

// 4. A call with no stamp (an older server) is this server's, as before.
reset();
await ring("ck4", "inv4", undefined);
assert.equal(watches, 1);
await answer("ck4");
assert.deepEqual(accepted, ["inv4"]);

// 5. This server has not reported its stamp yet: the ring waits while the
// servers are asked, touches no server meanwhile, and rings on once its stamp is its own.
reset();
setList([{ url: A, webOrigin: null, ns: "a" }, { url: B, webOrigin: null, ns: "b", stamp: "internal.b.test" }]);
learn = () => setList([{ url: A, webOrigin: null, ns: "a", stamp: "internal.a.test" }, { url: B, webOrigin: null, ns: "b", stamp: "internal.b.test" }]);
await ring("ck5", "inv5", "internal.a.test");
await flush();
assert.equal(refreshes, 1);
assert.deepEqual(ended, []);
assert.equal(watches, 1, "watched once it is known to be this server's");
await answer("ck5");
assert.deepEqual(accepted, ["inv5"]);

// 6. Answered while the check is still out: the answer waits for it, and a
// ring that turns out to be another server's is failed, never accepted.
reset();
setList([{ url: A, webOrigin: null, ns: "a" }, { url: B, webOrigin: null, ns: "b", stamp: "internal.b.test" }]);
let release;
mock.module("../../serverSwitch", () => ({ refreshServerStamps: () => new Promise((r) => { release = r; }) }));
await ring("ck6", "inv6", "mystery.example.org");
assert.equal(watches, 0);
const answering = answer("ck6");
await flush();
release();
await answering;
await flush();
assert.deepEqual(accepted, [], "a ring nobody owns is never answered");
assert.ok(failed.includes("ck6") || ended.some((e) => e.id === "ck6"), "the call is ended, not left ringing");
assert.equal(watches, 0);

process.exitCode = 0;
console.log("callKit server: ok");
