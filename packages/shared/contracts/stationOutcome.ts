// The outcomes a station's record (workflow_runs.node_statuses[].outcome) can
// carry beyond "success" and "failure". A gate records the key a person
// answered with; a script station records "carried" when it ended red and the
// run went on past it on purpose, as its graph routes a success: change.cast's
// Local CI, still red after the session's turn on it, opens the pull request
// so GitHub's CI judges the change against main. Its node_status is
// "completed", and a reader draws it as neither passed nor failed.

/** A script station that ended red, and the run went on past it as its graph routes a success. */
export const CARRIED_OUTCOME = "carried";

/** The environment variable naming the file a script station writes its declared outcome to (`carried`). */
export const STATION_OUTCOME_ENV = "CAST_STATION_OUTCOME";

export const isCarriedOutcome = (outcome: string | null | undefined): boolean => outcome === CARRIED_OUTCOME;

/** A run's merge as the server records one a person made outside it (convex deployCarries.recordOutsideMerge): the
 *  merge's sha and time, and who merged it when GitHub said. */
export type OutsideMergeRun = { merge?: { sha?: string | null; outside?: boolean | null; by?: string | null; at?: number | null } | null };

/** "Merged outside the run at fec4c95 by ashot" (who only when recorded), or null for a run whose merge was its own. */
export function outsideMergeLine(run: OutsideMergeRun | null | undefined): string | null {
  const m = run?.merge;
  return m?.outside && m.sha ? `Merged outside the run at ${m.sha.slice(0, 7)}${m.by ? ` by ${m.by}` : ""}` : null;
}

/** The stations that land a change (the change flow's merge, the wait for green main, onto main, retest, the line's
 *  rebase, ship and watch): a merge made outside the run does their work, so their failure is moot. A check or a
 *  review is not one of them: a red CI a person merged over stays red. */
const LANDS = new Set(["merge", "moved", "retest", "wait_main", "onto_main", "landed", "rebase", "ship", "watch"]);

/** A landing station that failed before a person merged the run's change outside it (a refused merge, a rebase onto
 *  main, a retest): that merge made the failure moot, so a reader draws it as the merge, neither failed nor passed. */
export function failedBeforeOutsideMerge(run: OutsideMergeRun | null | undefined, node: { id?: string; node_id?: string; status: string; started_at?: number | null; completed_at?: number | null }): boolean {
  const at = run?.merge?.at;
  const leaf = (node.node_id ?? node.id ?? "").split("__").pop() ?? "";
  return node.status === "failed" && LANDS.has(leaf) && !!outsideMergeLine(run) && (at == null || (node.completed_at ?? node.started_at ?? 0) <= at);
}
