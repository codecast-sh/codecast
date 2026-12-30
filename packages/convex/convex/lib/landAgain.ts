// When an ended run can still go on by "Rebase and land" (workflow_runs.landAgainCore). A leaf with no imports, so any
// reader of whether a run is over for good can take it.

/** A landing step's own words for refusing a branch the default branch has moved past ("line: codecast/line-ct-58259
 *  is behind origin/main; rebase it first"): the one refusal a rebase answers. */
export const BEHIND_MAIN = /\S+ is behind (?:origin\/)?\S+?[;,.\s]/;

/** Why "Rebase and land" cannot start on a run, or null: the run ended, a person answered Ship on its card, and its
 *  landing step refused the branch only because the default branch moved past it. */
export function landAgainRefusal(run: { status: string; gate_response?: string | null; node_statuses?: Array<{ node_id: string; status: string; result_preview?: string | null }> | null }): string | null {
  if (run.status !== "completed" && run.status !== "failed") return `The run is ${run.status}: it has not ended`;
  if (!/^\s*(?:\[?S\]?|ship\b)/i.test(run.gate_response ?? "")) return "Nobody answered Ship on its card";
  const landing = [...(run.node_statuses ?? [])].reverse().find((n) => n.node_id === "ship" || n.node_id === "merge");
  if (!landing || landing.status !== "failed" || !BEHIND_MAIN.test(`${landing.result_preview ?? ""} `)) return "Its landing step did not refuse it for being behind the default branch";
  return null;
}
