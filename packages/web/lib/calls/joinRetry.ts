// A join whose connection fails is asked again, not given up.
//
// A person on bad WiFi pressed Join and lost the call to one dropped packet:
// the token request is a Convex action, and the client rejects an action that
// was in flight when its socket dropped, though asking again is harmless.
// LiveKit's own handshake fails the same way. A refusal (not on the team, a
// bad token) is an answer and is never retried.
import { ConnectionErrorReason } from "livekit-client";

/** About a minute of waiting, on top of the time each attempt takes. */
export const JOIN_RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000];

const ANSWERED = new Set<unknown>([
  ConnectionErrorReason.NotAllowed,
  ConnectionErrorReason.Cancelled,
  ConnectionErrorReason.LeaveRequest,
  ConnectionErrorReason.ServiceNotFound,
]);

export function isConnectionLoss(err: any): boolean {
  if (err?.name === "ConnectionError") return !ANSWERED.has(err.reason);
  return String(err?.message ?? "").includes("Connection lost while action was in flight");
}

/** Run one step of a join until it lands, is refused, or runs out of tries.
 *  Resolves undefined when the join was superseded meanwhile. */
export async function untilConnected<T>(step: () => Promise<T>, superseded: () => boolean): Promise<T | undefined> {
  for (let i = 0; ; i++) {
    try {
      return await step();
    } catch (err) {
      if (superseded()) return undefined;
      if (i >= JOIN_RETRY_DELAYS_MS.length || !isConnectionLoss(err)) throw err;
    }
    await new Promise((r) => setTimeout(r, JOIN_RETRY_DELAYS_MS[i]));
    if (superseded()) return undefined;
  }
}

// What "Try again" repeats: the request that failed, whole. A start carries
// who it rings and a private room its wall; joining by room key alone put the
// person in an empty call believing somebody was being rung. Held where the
// join runs (the voice host on a desktop, the app on a phone).
let failedAsk: { roomKey: string; run: () => Promise<void> } | null = null;

export function rememberFailedAsk(roomKey: string, run: () => Promise<void>): void {
  failedAsk = { roomKey, run };
}

export function forgetFailedAsk(): void {
  failedAsk = null;
}

/** Repeat the failed request, or plainly join when none is held. Always the
 *  request itself, never the start dialog: that one offers a new call. */
export function repeatFailedAsk(roomKey: string, join: () => Promise<void>): Promise<void> {
  const ask = failedAsk?.roomKey === roomKey ? failedAsk : null;
  failedAsk = null;
  return ask ? ask.run() : join();
}

/** The one failure with nothing to repeat: the call a ring was for is over,
 *  and pressing on would open a new one with nobody in it. */
export const CALL_OVER = "That call already ended";
