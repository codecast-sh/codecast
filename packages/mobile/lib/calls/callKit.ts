// CallKit + PushKit bridge — the phone-call experience for huddles.
//
// expo-callkit-telecom owns the SYSTEM side: the lock-screen incoming-call UI,
// the AVAudioSession during a CallKit call, and PushKit registration (done
// natively at app launch, so a KILLED app still gets VoIP pushes; the module
// parses the payload and reports the call to CallKit before JS runs). We own
// MEDIA (LiveKit, via callManager) and the CONTROL PLANE (Convex invites).
//
// The seams, and why each is shaped this way:
// - Answer  → CallKit activates the audio session itself. Our joinCall must
//   NOT call LiveKit's AudioSession.startAudioSession on that path (two owners
//   of one session = no audio). joinCall({ callKitManaged: true }) skips it;
//   LiveKit's WebRTC RTCAudioSession picks up CallKit's activation.
// - Media up → fulfillIncomingCallConnected (CallKit shows the timer). Fail →
//   failIncomingCallConnected (CallKit dismisses cleanly, no zombie call).
// - Decline / system end → declineInvite or leaveCall.
// - Ring settled elsewhere (answered on web, caller hung up, TTL) → we
//   reportCallEnded so the lock-screen UI goes away. The signal is the bridge's
//   own calls.ringLive check on the invite, held for as long as the ring is up,
//   independent of any screen being mounted and of sign-in: a live watch over
//   the app's socket, and a plain HTTPS read beside it for when that socket is
//   dead or held by sign-in (the module's own incomingCallTimeout, set to the
//   invite TTL, is the backstop).
// - Mute from the system UI (lock screen / CarPlay) → setMuted. Ours → CallKit
//   setMuted, so the system UI never lies.
//
// Guarded like every other native dep here (lib/gestureHandler, livekitNative):
// a JS bundle newer than the binary degrades to the notification ring.
import { AppState } from "react-native";
import { api } from "@codecast/convex/convex/_generated/api";
import { ConvexHttpClient } from "convex/browser";
import { convex, CONVEX_URL } from "../convex";
import { CALL_INVITE_TTL_MS, parseCallRingPush } from "@codecast/shared/contracts";
import { captureError } from "../analytics";
import { nativeModulePresent } from "../optionalNative";
import { nudgeSocket } from "../socketNudge";
import { BOOT_SERVER, DEFAULT_CONVEX_URL, readServerList } from "../serverConfig";
import { showNotice } from "../undoBar";
import { callServerVerdict, foreignCallNotice, type CallServerVerdict } from "./callServer";
import {
  acceptInvite,
  declineInvite,
  getCallSnapshot,
  joinCall,
  leaveCall,
  setMuted,
  subscribeCall,
} from "./callManager";

type CallKitApi = typeof import("expo-callkit-telecom");

let ck: CallKitApi | null | undefined;
let ckLoadError: string | null = null;
function getCallKit(): CallKitApi | null {
  if (ck !== undefined) return ck ?? null;
  try {
    // Probe the native registry FIRST, same as livekitNative. Wrapping the
    // package require alone is not enough: Metro evaluates the package's
    // inner imports lazily, so `requireNativeModule("ExpoCallKitTelecom")`
    // fires on the first property access — outside this try — and a binary
    // without the pod redboxes at boot ("Cannot find native module").
    // requireOptionalNativeModule is Expo's throw-free probe for exactly this.
    if (!nativeModulePresent("ExpoCallKitTelecom")) {
      ckLoadError = "ExpoCallKitTelecom native module absent (binary predates the pod)";
      ck = null;
      return null;
    }
    ck = require("expo-callkit-telecom");
  } catch (e: any) {
    ckLoadError = String(e?.message ?? e).slice(0, 300);
    ck = null;
  }
  return ck ?? null;
}

export const callKitAvailable = (): boolean => getCallKit() !== null;

// Convex auth readiness, fed by the root layout. A Lock Screen answer fires
// the instant the user slides, usually while the app is still cold starting —
// before ConvexAuthProvider has read the token from the keychain. A mutation
// sent then goes out unauthenticated, throws "Not authenticated", and the
// bridge reports the call failed (seen on device 2026-09-05: "Call failed"
// right after slide-to-answer). So the answer path waits for auth first,
// bounded well inside the module's 30s answer timeout.
let authReady = false;
let authWaiters: Array<(ok: boolean) => void> = [];
export function notifyCallKitAuth(ready: boolean): void {
  authReady = ready;
  if (ready) {
    const w = authWaiters;
    authWaiters = [];
    for (const r of w) r(true);
  }
}
function waitForAuth(timeoutMs: number): Promise<boolean> {
  if (authReady) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      authWaiters = authWaiters.filter((r) => r !== done);
      resolve(false);
    }, timeoutMs);
    const done = (ok: boolean) => {
      clearTimeout(t);
      resolve(ok);
    };
    authWaiters.push(done);
  });
}
const ANSWER_AUTH_WAIT_MS = 20_000;

// The CallKit session currently ringing / connected through us, if any:
// CallKit's id ↔ our invite + room. One at a time — a second CallKit call
// while one is up is the OS's "hold/end & accept" flow, which we map to
// end-old + accept-new (huddles have no hold).
//
// `server` is whether the ring is this server's. A ring whose stamp no known
// server owns yet waits as "checking" while the servers are asked who they are:
// nothing (the settle watch, the answer) touches the server until it is "ok".
type Active = { ckId: string; inviteId: string; roomKey: string; answered: boolean; server: "ok" | "checking" };
let active: Active | null = null;
let started = false;

// The ring's settle watch, held for as long as the ring is up.
let stopRingWatch: (() => void) | null = null;

function setActive(next: Active | null): void {
  if (next?.ckId !== active?.ckId) {
    stopRingWatch?.();
    stopRingWatch = null;
  }
  active = next;
  if (next && !next.answered && next.server === "ok" && !stopRingWatch) watchRing(next);
}

// Watch whether this ring's invite is still ringing, from the moment the ring
// is up. calls.ringLive needs no sign-in: a VoIP push wakes a killed app on a
// locked phone, where the keychain holding the session cannot be read, so a
// watch that waited for auth never started and the phone rang its full TTL
// after a desktop answer. The invite row is written before its push is sent,
// so `false` always means the ring settled (answered or declined elsewhere,
// cancelled, expired) and never "not synced yet".
//
// The push usually wakes an app that was suspended, not killed, and stays in
// the background while the phone is locked, so nothing else brings back the
// socket iOS killed meanwhile. That socket can still claim "ready", and Convex
// only gives up on it after 60 s, past the ring's own 45 s timeout: the phone
// rang its full TTL after the call was answered on web. So the ring proves the
// socket with its own watch (a new invite id, which no cache holds) and
// replaces it when the answer does not come.
//
// Sign-in can hold that socket too: Convex pauses it while a token is read and
// stops it while one is refreshed, and a cold launch does both, so the watch
// hears nothing for as long as that takes. The HTTPS reads (pollRing) depend on
// neither the socket nor sign-in, and whichever hears first ends the ring.
function watchRing(ring: Active): void {
  const watch = convex.watchQuery(api.calls.ringLive, { invite_id: ring.inviteId });
  const current = (): boolean | undefined => {
    try {
      return watch.localQueryResult();
    } catch {
      return undefined;
    }
  };
  // Latched, and settled by the ring ending: a stopped watch reads undefined
  // again, and a ring answered on the phone is joining over this socket.
  let proven = false;
  const read = () => {
    const live = current();
    if (live !== undefined) proven = true;
    if (live === false) void endCallKitRingIfStale(ring.ckId);
  };
  const unsubscribe = watch.onUpdate(read);
  const stopPoll = pollRing(ring);
  stopRingWatch = () => {
    proven = true;
    unsubscribe();
    stopPoll();
  };
  read();
  nudgeSocket(() => () => proven);
}

const RING_POLL_MS = 1_500;
const RING_POLL_MAX_MS = CALL_INVITE_TTL_MS + 5_000;

// Reads calls.ringLive over HTTPS until the ring ends. The next read is timed
// from the last one's start, so a request that never returns holds up nothing.
// A failed read says nothing about the ring.
function pollRing(ring: Active): () => void {
  const http = new ConvexHttpClient(CONVEX_URL);
  const until = Date.now() + RING_POLL_MAX_MS;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    if (stopped || Date.now() > until) return;
    timer = setTimeout(tick, RING_POLL_MS);
    http.query(api.calls.ringLive, { invite_id: ring.inviteId }).then(
      (live) => {
        if (!stopped && live === false) void endCallKitRingIfStale(ring.ckId);
      },
      () => {},
    );
  };
  tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

// ── outbound: our state → CallKit ─────────────────────────────────────────

/** Tell CallKit the ring settled (answered elsewhere / cancelled / expired). */
async function endCallKitRingIfStale(ckId: string): Promise<void> {
  const k = getCallKit();
  if (!k || active?.ckId !== ckId || active.answered) return;
  setActive(null);
  if (__DEV__) (global as any).__ckEvents?.push({ name: "bridge:endRingIfStale", e: { ckId } });
  try {
    await k.reportCallEnded(ckId, "remoteEnded");
  } catch {}
}

/** Our call ended (user hung up in-app, or media dropped): mirror to CallKit. */
async function endCallKitCall(reason: "local" | "remoteEnded" | "failed"): Promise<void> {
  const k = getCallKit();
  if (!k || !active) return;
  const { ckId } = active;
  setActive(null);
  if (__DEV__) (global as any).__ckEvents?.push({ name: "bridge:endCall:" + reason, e: { ckId } });
  try {
    if (reason === "local") await k.endCall(ckId);
    else await k.reportCallEnded(ckId, reason);
  } catch {}
}

// ── inbound: CallKit → our state ──────────────────────────────────────────

const RING_VERIFY_MS = 8_000;

function ringVerdict(stamp: unknown): CallServerVerdict {
  return callServerVerdict(stamp, readServerList(), DEFAULT_CONVEX_URL, BOOT_SERVER.convexUrl);
}

/** Ends a ring that is another server's before anything of ours touches it. */
async function refuseForeignRing(ckId: string, host: string): Promise<void> {
  if (active?.ckId === ckId) setActive(null);
  if (__DEV__) (global as any).__ckEvents?.push({ name: "bridge:foreignRing", e: { ckId, host } });
  showNotice(foreignCallNotice(host));
  try {
    await getCallKit()?.reportCallEnded(ckId, "unanswered");
  } catch {}
}

// The servers this phone knows are asked who they are (one of them may be the
// ring's); a stamp still nobody owns after that is another server's.
async function settleRingServer(ring: Active, stamp: unknown, host: string): Promise<boolean> {
  let verdict: CallServerVerdict = { kind: "foreign", host };
  try {
    const { refreshServerStamps } = await import("../serverSwitch");
    await Promise.race([refreshServerStamps(), new Promise<void>((r) => setTimeout(r, RING_VERIFY_MS))]);
    verdict = ringVerdict(stamp);
  } catch {}
  if (active?.ckId !== ring.ckId) return false;
  if (verdict.kind !== "here") {
    await refuseForeignRing(ring.ckId, verdict.host);
    return false;
  }
  setActive({ ...ring, server: "ok" });
  return true;
}

// The pending check of each ring that waits on it, for the answer to wait on.
const ringChecks = new Map<string, Promise<boolean>>();

function onSessionAdded(session: any) {
  // Only incoming sessions concern us (we never startOutgoingCall — a huddle
  // starts in-app, no CallKit outgoing UI needed).
  if (session?.origin !== "incoming") return;
  const ev = session.incomingCallEvent;
  const meta = parseCallRingPush(ev?.metadata);
  const inviteId = meta?.invite_id ?? ev?.serverCallId;
  const roomKey = meta?.room_key;
  if (!inviteId || !roomKey) return;
  // The cold-start read and the listener can both report the same session.
  if (active?.ckId === session.id) return;
  const stamp = ev?.metadata?.server;
  const verdict = ringVerdict(stamp);
  if (verdict.kind === "foreign") {
    void refuseForeignRing(session.id, verdict.host);
    return;
  }
  if (verdict.kind === "here") {
    setActive({ ckId: session.id, inviteId, roomKey, answered: false, server: "ok" });
    return;
  }
  const ring: Active = { ckId: session.id, inviteId, roomKey, answered: false, server: "checking" };
  setActive(ring);
  const check = settleRingServer(ring, stamp, verdict.host).finally(() => ringChecks.delete(ring.ckId));
  ringChecks.set(ring.ckId, check);
}

async function onAnswered(ev: { id: string; requestId: string }) {
  const k = getCallKit();
  if (!k || !active || active.ckId !== ev.id) return;
  // A ring still waiting to learn whose it is: nothing is answered before that.
  if (active.server === "checking" && !(await ringChecks.get(ev.id))) {
    await k.failIncomingCallConnected(ev.id, ev.requestId).catch(() => {});
    return;
  }
  if (!active || active.ckId !== ev.id) return;
  active.answered = true;
  // Answered here: nothing elsewhere can settle this ring any more.
  stopRingWatch?.();
  stopRingWatch = null;
  const { ckId, inviteId, roomKey } = active;
  const fail = async (reason: string) => {
    // A failed answer is silent on device (CallKit just says "Call failed"),
    // so name the reason where we can read it later.
    captureError(new Error(`CallKit answer failed: ${reason}`), {
      inviteId,
      roomKey,
      phase: getCallSnapshot().phase,
    });
    try {
      await k.failIncomingCallConnected(ckId, ev.requestId);
    } catch {}
    setActive(null);
  };
  try {
    if (!(await waitForAuth(ANSWER_AUTH_WAIT_MS))) {
      await fail("auth not ready within 20s");
      return;
    }
    // acceptInvite → respondInvite → joinCall; CallKit owns the audio session
    // on this path, so joinCall skips LiveKit's own start.
    await acceptInvite(inviteId, roomKey, { callKitManaged: true });
    if (getCallSnapshot().phase === "connected") {
      await k.fulfillIncomingCallConnected(ev.requestId);
    } else {
      await fail(getCallSnapshot().error ?? `phase ${getCallSnapshot().phase}`);
    }
  } catch (err: any) {
    await fail(String(err?.message ?? err));
  }
}

async function onEnded(ev: { id: string }) {
  if (!active || active.ckId !== ev.id) return;
  const { inviteId, answered } = active;
  setActive(null);
  if (answered) {
    // Ended from the system UI mid-call.
    await leaveCall();
  } else {
    // Declined from the lock screen (or the OS ended it before answer).
    await declineInvite(inviteId);
  }
}

function onSetMuted(ev: { id: string; muted: boolean }) {
  if (!active || active.ckId !== ev.id || !active.answered) return;
  void setMuted(ev.muted);
}

// ── lifecycle ─────────────────────────────────────────────────────────────

/** Mount once (root layout). Idempotent. */
export function startCallKitBridge(): void {
  if (started) return;
  const k = getCallKit();
  if (!k) return;
  started = true;

  const dbg = (name: string, e: any) => {
    if (__DEV__) (global as any).__ckEvents?.push({ name, e: JSON.parse(JSON.stringify(e ?? null)) });
  };
  // The bridge lives as long as the app does, so the listeners are never removed.
  k.addCallSessionAddedListener((e: any) => { dbg("sessionAdded", e); onSessionAdded(e.session); });
  k.addCallSessionUpdatedListener((e: any) => dbg("sessionUpdated", e));
  k.addCallSessionRemovedListener((e: any) => dbg("sessionRemoved", e));
  k.addCallAnsweredListener((e: any) => { dbg("answered", e); void onAnswered(e); });
  k.addCallEndedListener((e: any) => { dbg("ended", e); void onEnded(e); });
  k.addReportedCallEndedListener((e: any) => dbg("reportedEnded", e));
  k.addIncomingCallReportedListener((e: any) => dbg("incomingReported", e));
  k.addSetMutedActionListener((e: any) => onSetMuted(e));
  // PushKit token → server, so invites route through APNs VoIP.
  k.addVoIPPushTokenUpdatedListener((e: any) => void publishVoipToken(e?.token ?? null));
  // Cold start: the module queued the incoming session before JS was up.
  void k.getActiveCallSession().then((s: any) => s && onSessionAdded(s)).catch(() => {});
  // Token may already be there.
  const tok = k.getVoIPPushToken?.();
  if (tok?.token) void publishVoipToken(tok.token);

  // Our side → CallKit: hang-up in-app ends the CallKit call; mute in-app
  // updates the system UI.
  let lastPhase = getCallSnapshot().phase;
  let lastMuted = getCallSnapshot().muted;
  subscribeCall(() => {
    const s = getCallSnapshot();
    if (active?.answered) {
      if (lastPhase !== "idle" && s.phase === "idle") void endCallKitCall("local");
      if (s.phase === "error" && lastPhase !== "error") void endCallKitCall("failed");
      if (s.muted !== lastMuted) {
        const k2 = getCallKit();
        if (k2 && active) k2.setMuted(active.ckId, s.muted).catch(() => {});
      }
    }
    lastPhase = s.phase;
    lastMuted = s.muted;
  });
}

let lastPublished: string | null | undefined;
async function publishVoipToken(token: string | null): Promise<void> {
  if (token === lastPublished) return;
  lastPublished = token;
  try {
    await convex.mutation(api.users.storeVoipPushToken, { voip_push_token: token });
  } catch {
    // Not authenticated yet at cold start: the token listener fires again on
    // the next launch, and AuthGate re-runs the bridge start after sign-in.
    lastPublished = undefined;
  }
}

/** Re-publish after auth becomes available (cold start races sign-in). */
export function republishVoipToken(): void {
  const k = getCallKit();
  const tok = k?.getVoIPPushToken?.();
  if (tok?.token && tok.token !== lastPublished) void publishVoipToken(tok.token);
}

if (__DEV__) {
  (global as any).__ckEvents = [] as any[];
  (global as any).__callKit = {
    available: callKitAvailable,
    loadError: () => ckLoadError,
    events: () => (global as any).__ckEvents,
    mod: () => getCallKit(),
    active: () => active,
    // Simulate a VoIP-push-reported ring without APNs (the simulator has no
    // PushKit): reports straight to CallKit, same code path from there on.
    ring: async (inviteId: string, roomKey: string, name = "Teammate") => {
      const k = getCallKit();
      if (!k) return "no-callkit";
      await k.reportIncomingCall({
        eventId: `sim:${Date.now()}`,
        serverCallId: inviteId,
        hasVideo: false,
        caller: { id: "sim", displayName: name },
        metadata: { type: "huddle_ring", invite_id: inviteId, room_key: roomKey },
      } as any);
      return "reported";
    },
  };
}
