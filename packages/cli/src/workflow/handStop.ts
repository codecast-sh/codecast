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

/** Waits for word that a session the run stopped is gone, asking for the stop again as each ask expires. */
export class GoneProof {
  private askedAt: number | null = null;
  constructor(private readonly kill: () => Promise<unknown>) {}

  async ask(): Promise<void> {
    if (this.askedAt !== null && performance.now() - this.askedAt < KILL_AGAIN_MS) return;
    // One that did not go through is asked again at the next read.
    if (await this.kill()) this.askedAt = performance.now();
  }

  /** Whether this read of the row shows it gone. A read that failed (null) shows nothing; a row that is no longer
   *  there (undefined) was deleted. A server that keeps no record can never say: its stop is taken at its word. */
  async shows(row: any): Promise<boolean> {
    if (row === undefined || (row?.is_killed && !stopOf(row))) return true;
    if (stopOf(row)?.gone_at && !row.is_live) return true;
    await this.ask();
    return false;
  }
}

/**
 * Stops a run's session and waits until it is gone: "gone", or why that cannot be said. "away" is a machine offline at
 * every read, which says nothing about what still runs there, so it counts as gone only when somebody stopped the
 * session themselves: that is how a person says a machine is never coming back. One that does come back runs the stop
 * first thing (daemonCommandUtils.ts reissueMissedKills). `onWait` runs at every read and may throw to end the wait.
 */
export async function stopAndProve(readRow: () => Promise<any>, kill: () => Promise<unknown>, opts: { graceMs: number; pollIntervalMs?: number; onWait?: () => Promise<void> }): Promise<"gone" | "away" | "unproven"> {
  const proof = new GoneProof(kill);
  await proof.ask();
  const until = Date.now() + opts.graceMs;
  let away: boolean | null = null;
  let somebody = false;
  while (Date.now() < until) {
    const row = await readRow();
    if (await proof.shows(row)) return "gone";
    if (row) {
      away = away !== false && !!stopOf(row)?.machine_away;
      somebody = !!stoppedBySomebody(row);
    }
    await opts.onWait?.();
    await new Promise((r) => setTimeout(r, opts.pollIntervalMs ?? 10_000));
  }
  return !away ? "unproven" : somebody ? "gone" : "away";
}

/** Why nothing was started in the place of a session not shown to be gone, and what lets the run go on. */
export const notShownGone = (shortId: string, proof: "away" | "unproven"): string =>
  proof === "away"
    ? `its session ${shortId} is not confirmed stopped, because its machine is offline, and a second one could work beside it. Resume the run once that machine is back; if it never will be, stop the session with cast kill ${shortId} first`
    : `its session ${shortId} is not confirmed stopped by its machine, and a second one would work beside it. Resume the run once that session has ended`;
