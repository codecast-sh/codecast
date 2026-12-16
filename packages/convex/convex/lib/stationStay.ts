// When a station's progress report starts its clock (updateProgress in workflow_runs.ts).

type Prev = { status: string; started_at?: number; visits?: number; asks?: number } | undefined;
type Report = { node_id?: string; node_status?: string; visits?: number; free_visit?: boolean };
type Run = { current_node_id?: string; visits_reset_at?: number; created_at: number };

/**
 * Entering a station (into running, or a new visit) starts its clock and its words; a progress line while it runs keeps
 * both, so a wait's "since" and deadline count from entry and no earlier visit's line carries over.
 *
 * A station asked again in place is the same stay: it keeps its first start, and `asks` counts the asks. That is a
 * runner's free entry (`free_visit`, a route that spends no visit) into the station the run never left, which last
 * finished in this attempt. Union's Merge, in line for the lease, exits 10 and its free edge asks it again; a restarted
 * clock read ct-111694's hours in line as a two-hour stall after Read. Nothing else keeps the clock: a resume as a new
 * attempt, a reask at a gate's asker and a self-loop that spends a visit all report the same visit count with no flag,
 * and each is a fresh start that verdicts and standing answers date from (orgLineMerge, changeApprovals, gateChoices).
 */
export function stationStay(prev: Prev, args: Report, run: Run): { entering: boolean; asks?: number } {
  const running = args.node_status === "running";
  const attempt = run.visits_reset_at ?? run.created_at; // orgLineMerge.runAttempt
  const reask = running && args.free_visit === true && run.current_node_id === args.node_id && !!prev
    && (prev.status === "completed" || prev.status === "failed") && prev.started_at !== undefined && prev.started_at >= attempt;
  if (reask) return { entering: false, asks: (prev!.asks ?? 1) + 1 };
  const entering = running && (prev?.status !== "running" || (args.visits !== undefined && args.visits !== prev?.visits));
  return { entering, asks: entering ? undefined : prev?.asks };
}
