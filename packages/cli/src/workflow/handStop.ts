// How a station's session was stopped, as the server keeps it (convex lib/stopRecord.ts), and the proof that it is gone.
// A person who stops a driver has decided: nothing starts another in its place. One the run stopped itself can be
// replaced, but only once its machine has said its process is gone: a kill expires after five minutes unrun, and a
// second driver started on the kill alone works the same tree beside the first (ct-117025).

/** The stop on a session's row (`stopped`), or null while it stands. */
type Stop = { at: number; cause: string; by: string | null; run_id: string | null; gone_at: number | null; machine_away: boolean };
const stopOf = (row: any): Stop | null => row?.stopped ?? null;

/** Whether the row's session was stopped: killed, or closed. */
export const isStopped = (row: any): boolean => !!row?.is_killed || !!stopOf(row);

/** Who stopped the session, in words, or null when nobody but a run did. A stop with no name on it counts as somebody's:
 *  taken for the run's own, it would be answered with a second driver. */
export function stoppedBySomebody(row: any): string | null {
  const stop = stopOf(row);
  if (!isStopped(row) || stop?.run_id) return null;
  if (stop?.by) return stop.by;
  return !stop || stop.cause === "unknown" ? "somebody the record does not name" : `codecast (${stop.cause})`;
}

// A kill waits five minutes for its machine (DAEMON_COMMAND_TTL_MS), then has to be asked for again.
const KILL_AGAIN_MS = 5 * 60_000;

/** "gone", or why that cannot be said, and who had stopped it by then when somebody besides the run did. */
export type StopProof = { proof: "gone" | "away" | "unproven"; by: string | null };

/** Whether the server that sent this row keeps who stopped a session: one older than the record sends no such field, and
 *  refuses a kill that names its run. */
export const keepsStops = (row: any): boolean => !!row && "stopped" in row;

/**
 * Stops a run's session and waits until its machine says it is gone, asking again as each kill expires. A failed read
 * and a row the read does not list show nothing. "away" is a machine offline at every read, which says nothing about
 * what still runs there, so it counts as gone only when somebody stopped the session themselves: that is how a person
 * says a machine is never coming back. One that does come back runs the stop first thing (daemonCommandUtils.ts
 * reissueMissedKills). A server that keeps no record can never say more than that it took the kill and the session is
 * not live, so that has to do. `kill` hears whether the server keeps the record; `onWait` runs at every read and may
 * throw to end the wait.
 */
export async function stopAndProve(readRow: () => Promise<any>, kill: (kept: boolean) => Promise<unknown>, opts: { graceMs: number; pollIntervalMs?: number; onWait?: () => Promise<void> }): Promise<StopProof> {
  let askedAt: number | null = null;
  const until = Date.now() + opts.graceMs;
  let away: boolean | null = null;
  let by: string | null = null;
  do {
    const row = await readRow();
    const stop = stopOf(row);
    if (row) by = stop && stoppedBySomebody(row);
    // Its machine's word stands, from an earlier stop too: asked again, one gone offline since could not repeat it.
    if (stop?.gone_at && !row.is_live) return { proof: "gone", by };
    // Anything else shows what came of the kill only in a read made after it was taken.
    if (row && askedAt !== null) {
      if (!stop && (row.is_killed || (!keepsStops(row) && !row.is_live))) return { proof: "gone", by };
      away = away !== false && !!stop?.machine_away;
    }
    // One that did not go through is asked again at the next read.
    if (row !== null && (askedAt === null || performance.now() - askedAt >= KILL_AGAIN_MS) && await kill(keepsStops(row))) askedAt = performance.now();
    await opts.onWait?.();
    await new Promise((r) => setTimeout(r, opts.pollIntervalMs ?? 10_000));
  } while (Date.now() < until);
  return { proof: !away ? "unproven" : by ? "gone" : "away", by };
}

/** Why nothing was started in the place of a session not shown to be gone, and what lets the run go on. */
export const notShownGone = (shortId: string, proof: StopProof["proof"]): string =>
  proof === "away"
    ? `its session ${shortId} is not confirmed stopped, because its machine is offline, and a second one could work beside it. Resume the run once that machine is back; if it never will be, stop the session with cast kill ${shortId} first`
    : `its session ${shortId} is not confirmed stopped by its machine, and a second one would work beside it. Resume the run once that session has ended`;
