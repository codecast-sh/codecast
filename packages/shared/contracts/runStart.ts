// Whether a runner ever took a workflow run past its start, read from the
// stations it reported on. A runner continues a live run it took that far,
// where it stands, and starts only a pending run afresh (cast workflow
// run-daemon). So a run no runner ever took past its start has nothing to
// continue: a resume puts it back to pending (workflow_runs.resumeRunAt).
// Marked running, every runner reads it as a run another runner drives and
// refuses it, and it stays running with nothing driving it.

export type RunStart = {
  current_node_id?: string | null;
  node_statuses?: ReadonlyArray<{ node_id: string; status: string }>;
};

export const tookPastStart = (run: RunStart): boolean =>
  !!run.current_node_id && (run.node_statuses ?? []).some((n) => n.node_id !== run.current_node_id || n.status !== "pending");

/**
 * How long the machine that took a run waits for the run's worktree (cli flowAcquire.ts). Union's three installs take a
 * few minutes; a wait for a place in the machine's materialize slot comes on top. The run is still pending meanwhile.
 */
export const RUN_WORKTREE_WAIT_MS = 20 * 60_000;

/**
 * How long a run a machine took may stay pending before the server fails it as one no runner will claim (convex
 * failStrandedPendingRuns). It outlasts the wait above, with room for the fetch before it and the runner's start after:
 * at half that wait it failed 24 runs in an hour that were only waiting their turn for a worktree (ct-121887).
 */
export const STRANDED_PENDING_MS = RUN_WORKTREE_WAIT_MS + 5 * 60_000;
