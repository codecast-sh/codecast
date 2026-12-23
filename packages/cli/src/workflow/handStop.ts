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

  /** Whether this read of the row shows it gone. A server that keeps no record can never say: its stop is taken at its word. */
  async shows(row: any): Promise<boolean> {
    if (!row || (row.is_killed && !stopOf(row))) return true;
    const stop = stopOf(row);
    if (stop?.gone_at && !row.is_live) return true;
    await this.ask();
    return false;
  }
}

/**
 * Stops the session a resumed run's station had before, and waits until it is gone: "gone", or why that cannot be said.
 * "away" when its machine has been offline throughout: that machine runs the stop first thing when it is back
 * (daemonCommandUtils.ts reissueMissedKills), and a host that is gone for good never answers.
 */
export async function stopAndProve(readRow: () => Promise<any>, kill: () => Promise<unknown>, opts: { graceMs: number; pollIntervalMs?: number }): Promise<"gone" | "away" | "unproven"> {
  const proof = new GoneProof(kill);
  await proof.ask();
  const until = Date.now() + opts.graceMs;
  let away = false;
  while (Date.now() < until) {
    const row = await readRow();
    if (await proof.shows(row)) return "gone";
    away = !!stopOf(row)?.machine_away;
    await new Promise((r) => setTimeout(r, opts.pollIntervalMs ?? 10_000));
  }
  return away ? "away" : "unproven";
}
