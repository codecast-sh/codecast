// `cast hibernate` for a session the Claude SDK backend hosts (`cast _claude-sdk-host`).
//
// A tmux session is parked by killing its pane. An SDK session has no pane:
// its claude runs under a host process, so the park stops that host and keeps
// the conversation's binding (ClaudeSdkBackend.park). Everything else is the
// pane park's, passed in by the daemon: the same refusals, the same expected
// exit that keeps the stop from reading as a session that ended, the same park
// ledger and hibernated stamp. Waking needs nothing of its own. A send and
// `cast wake` both reach a bound conversation whose host is gone through the
// backend's ensure(), which starts a host resuming the transcript, and the
// daemon's bind for that resume clears the park.

import type { HibernationCandidate } from "./hibernation.js";

export interface SdkParkBackend {
  isRunning(conversationId: string): boolean;
  hostStartedAt(conversationId: string): number | undefined;
  park(conversationId: string, hooks: { ready: () => boolean | Promise<boolean>; parked: () => void }): Promise<boolean>;
}

export interface SdkParkDeps {
  backend: SdkParkBackend;
  /** Every gate a pane park applies (hibernationRefusalReason), or null. */
  refusal: () => Promise<string | null>;
  /** The candidate's status still holds and nothing is being delivered to it. */
  unchanged: () => boolean;
  /** The session's Claude transcript, or null when there is none. */
  transcript: () => string | null;
  /** Work running inside Claude's process (inProcessWorkRefusal), counted from `sinceMs`. */
  workRefusal: (transcriptPath: string, sinceMs: number) => Promise<string | null>;
  /** The host's exit is about to be the park's. Returns the settle: true once parked, false when it was not. */
  expectExit: () => (parked: boolean) => void;
  /** Record the park: the ledger, the hibernated status and stamp, the heartbeat. */
  markParked: () => void;
}

const parking = new Set<string>();

/** Park one SDK-hosted session. Null when parked, else the refusal. */
export async function parkSdkHostedSession(cand: HibernationCandidate, conversationId: string, d: SdkParkDeps): Promise<string | null> {
  if (parking.has(cand.sessionId)) return "in-flight-messages";
  if (!d.backend.isRunning(conversationId)) return "no-live-host";
  parking.add(cand.sessionId);
  let settle: ((parked: boolean) => void) | undefined;
  try {
    const refusal = await d.refusal();
    if (refusal) return refusal;
    const transcript = d.transcript();
    if (!transcript) return "not-a-claude-transcript";
    // The host starts before its claude, so this counts at least all of claude's work.
    const work = await d.workRefusal(transcript, d.backend.hostStartedAt(conversationId) ?? -Infinity);
    if (work) return work;
    const stopped = await d.backend.park(conversationId, {
      ready: () => {
        if (!d.unchanged()) return false;
        settle = d.expectExit();
        return true;
      },
      parked: () => {
        settle!(true);
        settle = undefined;
        d.markParked();
      },
    });
    return stopped ? null : "evidence-changed";
  } catch {
    return "evidence-unavailable";
  } finally {
    settle?.(false);
    parking.delete(cand.sessionId);
  }
}
