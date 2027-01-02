// The stations of a run a change's page lists (docs/architecture/changes.md CH12): the checks, the review, a fix, a
// judge, an eval, a landing. What a flow puts between them (opening the pull request, the fan-out and its join, the step
// that routes on the verdicts, a segment's ends) is on the run's own page. Pure, with relative imports only.
import { SHIPPED_FLOWS } from "../line/shippedFlows.generated";
import type { ReportStep } from "../line/runReport";

type GraphNode = { id: string; type?: string; fold?: unknown; segment_exit?: unknown };

/** Shapes a flow is wired with: no work of their own, whatever they came to. */
const WIRING = new Set(["start", "exit", "parallel_fanout", "parallel_fanin", "conditional"]);
/** Work a flow does for itself, by the library's names. */
const OWN_WORK = new Set(["pr", "round", "moved", "onto_main", "ci_card", "present"]);

/** The library's own station of each id, for a run whose graph is not read yet or keeps no marks. */
const LIBRARY = new Map<string, GraphNode>(SHIPPED_FLOWS.filter((f) => f.slug === "change" || f.slug === "personal").flatMap((f) => (f.nodes as ReadonlyArray<GraphNode>).map((n) => [n.id, n] as const)));

const LOOK_FIRST = new Set<ReportStep["state"]>(["live", "waiting", "failed"]);
/** The step to look at: the one that runs or waits, else the last that failed. */
export const focusStep = (steps: ReadonlyArray<ReportStep>): ReportStep | null =>
  steps.find((s) => s.state === "live" || s.state === "waiting") ?? [...steps].reverse().find((s) => LOOK_FIRST.has(s.state)) ?? null;

/** The steps that mean something to a person, in the order they ran. A step the flow does for itself shows only where it is what went wrong. */
export function meantSteps(steps: ReadonlyArray<ReportStep>, graph?: ReadonlyArray<GraphNode> | null): ReportStep[] {
  const nodes = new Map((graph ?? []).map((n) => [n.id, n]));
  return steps.filter((s) => {
    const own = nodes.get(s.id), library = LIBRARY.get(s.id);
    if (WIRING.has(own?.type ?? library?.type ?? "") || own?.segment_exit || library?.segment_exit) return false;
    const internal = !!own?.fold || !!library?.fold || OWN_WORK.has(s.id.split("__").pop()!);
    return !internal || s.state === "failed" || s.state === "waiting";
  });
}
