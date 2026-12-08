// The declared verdict a parked session held when an idle compaction began.
// The compaction runs no turn, so its settle is that same verdict. The daemon's
// stamp fence alone cannot carry it after a restart: the turn mark died with
// the old process, the compaction summary fills the transcript tail the
// restart-proof reader falls back on, and that reader then dates the turn to
// the compaction, so the pin read as an older turn's and the session filed
// under Needs You (jx7etyd, jx7fgqb, jx755pr on 2026-11-28).
const held = new Map<string, { verdict: "dormant" | "done"; since: number }>();

/** A hook status arrived. A compaction starting from a declared "done" or
 *  "dormant" holds that verdict; a new prompt (UserPromptSubmit, "thinking")
 *  or the process ending spends it. */
export function noteCompactionStatus(sessionId: string, status: string, statusBefore: string | undefined, now = Date.now()): void {
  if (status === "compacting") {
    if (statusBefore === "done" || statusBefore === "dormant") held.set(sessionId, { verdict: statusBefore, since: now });
  } else if (status === "thinking" || status === "stopped") {
    held.delete(sessionId);
  }
}

/** Input delivered at `ts`: one after the compaction began is a new turn and
 *  spends the held verdict; a resync of older input does not. */
export function spendCompactionVerdict(sessionId: string, ts: number): void {
  if (ts >= (held.get(sessionId)?.since ?? Infinity)) held.delete(sessionId);
}

/** The verdict held across a compaction, if no turn has started since. */
export function compactionVerdict(sessionId: string): "dormant" | "done" | null {
  return held.get(sessionId)?.verdict ?? null;
}
