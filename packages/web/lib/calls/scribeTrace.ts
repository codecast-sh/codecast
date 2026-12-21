// Why a seated huddle has no live transcript (ct-115826).
//
// Every way the auto-scribe can decline is silent by design: the verdict
// holds, a guard in callManager.autoScribe returns, or a refused start is
// swallowed so a huddle never shows a transcript error. When every desktop seat
// stopped asking (cl-292, cl-293) nothing anywhere said which of those it was.
// These three events say it: the seat (taken, and whether deliberately), each
// change of the verdict with the inputs it was made from, and what each ask
// came to. Counts and enums only, never a transcript word, a name or a key, and
// capped per room for the life of the window.
import { parseRoomKey } from "@codecast/shared/contracts";
import { track as trackEvent } from "../analytics";
import type { AutoScribeInput, AutoScribeVerdict } from "./autoScribe";

/** Per room and event, for the life of the window. */
export const SCRIBE_TRACE_CAP = 12;

export type ScribeAskOutcome =
  | "scribe"
  | "not_scribe"
  | "error"
  | "no_convex"
  | "no_room"
  | "other_room"
  | "in_flight";

const sent = new Map<string, number>();
const lastDecision = new Map<string, string>();

function roomKind(roomKey: string): "dm" | "channel" | "session" | "other" {
  const kind = parseRoomKey(roomKey)?.kind;
  return kind === "dm" || kind === "channel" || kind === "session" ? kind : "other";
}

function underCap(event: string, roomKey: string): boolean {
  const k = `${event}|${roomKey}`;
  const n = sent.get(k) ?? 0;
  if (n >= SCRIBE_TRACE_CAP) return false;
  sent.set(k, n + 1);
  return true;
}

/** A seat this window took (callManager, at "connected"). */
export function traceScribeSeat(roomKey: string, deliberate: boolean, rejoin: boolean): void {
  if (!underCap("call_scribe_seat", roomKey)) return;
  trackEvent("call_scribe_seat", { room: roomKind(roomKey), deliberate, rejoin });
}

function liveState(i: AutoScribeInput): "loading" | "none" | "open" | "mine" | "other" {
  if (i.live === undefined) return "loading";
  if (i.live === null) return "none";
  if (i.live.startedBy === null) return "open";
  return i.live.startedBy === i.meId ? "mine" : "other";
}

/** The auto-scribe's verdict for a seated room, sent when it or its inputs change. */
export function traceScribeDecision(i: AutoScribeInput, verdict: AutoScribeVerdict): void {
  if (!i.roomKey) return;
  const props = {
    room: roomKind(i.roomKey),
    verdict,
    deliberate: i.deliberate,
    roster: i.rosterIds.length,
    live: liveState(i),
    me: !!i.meId,
    scribe_active: i.scribeActive,
    transcribe_off: i.transcribeOff,
    lapsed: !!i.scribeLapsed,
  };
  const sig = JSON.stringify(props);
  if (lastDecision.get(i.roomKey) === sig) return;
  lastDecision.set(i.roomKey, sig);
  if (!underCap("call_scribe_decision", i.roomKey)) return;
  trackEvent("call_scribe_decision", props);
}

/** What one automatic ask came to: a guard that returned, or the start's answer. */
export function traceScribeAsk(roomKey: string, outcome: ScribeAskOutcome, error?: unknown): void {
  if (!underCap("call_scribe_ask", roomKey)) return;
  trackEvent("call_scribe_ask", {
    room: roomKind(roomKey),
    outcome,
    ...(outcome === "error" ? { error: errorName(error) } : {}),
  });
}

/** The error's class, never its message: a server message can quote input. */
function errorName(error: unknown): string {
  const name = error instanceof Error ? error.name || "Error" : typeof error;
  return name.slice(0, 32);
}

export function _resetScribeTraceForTests(): void {
  sent.clear();
  lastDecision.clear();
}
