// The exits a hibernation park expects. A park stops a session's agent (a
// pane's kill, an SDK host's stop), and that agent's last "stopped" must not
// read as a session that ended: while the park commits it is held, and replayed
// if the park does not happen; once parked it is dropped. A wake clears the
// record (the daemon's clearHibernationPark).

import type { AgentStatus } from "@codecast/shared/contracts";

export type HibernationExit = { phase: "committing" | "parked"; replayStop?: () => void };
export const expectedHibernationExits = new Map<string, HibernationExit>();

/** True when this "stopped" belongs to a park, which holds it (committing) or drops it (parked). */
export function deferHibernationHookStop(sessionId: string, status: AgentStatus, replay: () => void): boolean {
  const expected = expectedHibernationExits.get(sessionId);
  if (!expected || status !== "stopped") return false;
  if (expected.phase === "committing") expected.replayStop = replay;
  return true;
}

/**
 * The park of `sessionId` is about to stop its agent. Returns the settle: true
 * once the agent is parked (its stops are dropped from then on), false when the
 * park did not happen (a held stop is replayed). A false after a true, or after
 * a wake cleared the record, changes nothing.
 */
export function expectHibernationExit(sessionId: string): (parked: boolean) => void {
  const expected: HibernationExit = { phase: "committing" };
  expectedHibernationExits.set(sessionId, expected);
  return (parked) => {
    if (expected.phase === "parked" || expectedHibernationExits.get(sessionId) !== expected) return;
    if (parked) {
      expected.phase = "parked";
      delete expected.replayStop;
      return;
    }
    expectedHibernationExits.delete(sessionId);
    expected.replayStop?.();
  };
}
