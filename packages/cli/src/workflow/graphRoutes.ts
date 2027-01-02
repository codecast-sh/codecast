// Where a run goes in its graph, read from the graph and the context alone: a fan-out's branches and the join they meet
// at, the option a person chose, and the stations a finished run ends by.
import { evalCondition } from "./condition";
import type { WorkflowGraph, WorkflowNode } from "./types";

/** The fanin node a fanout's branches converge on, or null. */
export function findFanin(node: WorkflowNode, graph: WorkflowGraph): WorkflowNode | null {
  const branches = graph.edges.filter(e => e.from === node.id).map(e => graph.nodes.get(e.to)).filter((n): n is WorkflowNode => !!n);
  for (const b of branches) {
    const to = graph.edges.find(e => e.from === b.id)?.to;
    const n = to ? graph.nodes.get(to) : undefined;
    if (n?.type === "parallel_fanin") return n;
  }
  return null;
}

/** The branches a fan-out runs as it starts. */
export const fanoutBranches = (node: WorkflowNode, graph: WorkflowGraph, context: Record<string, string>): WorkflowNode[] =>
  graph.edges.filter(e => e.from === node.id && (!e.condition || evalCondition(e.condition, context))).map(e => graph.nodes.get(e.to)).filter((n): n is WorkflowNode => !!n);

/** The station or end of a finished run that keeps its subject (`keep_subject`): a passed station first, else the end itself. */
export function subjectKept(graph: WorkflowGraph, completed: ReadonlyArray<string>, end: WorkflowNode): WorkflowNode | null {
  return completed.map((id) => graph.nodes.get(id)).find((n) => n?.keep_subject) ?? (end.keep_subject ? end : null);
}

/**
 * A subject's change found already on upstream when frozen again has nothing left to check or land: the run goes to
 * its exit and ends done, rather than back through stages that would read an empty change. A station whose own edges
 * read `change_landed` routes that case itself (the personal flow deploys what landed), so it has none. Null when the
 * run goes on by the station's edges.
 */
export function landedExitOf(graph: WorkflowGraph, current: WorkflowNode, context: Record<string, string>): WorkflowNode | null {
  if (current.backend !== "subject" || !context["change_landed"]) return null;
  if (graph.edges.some((e) => e.from === current.id && /\bchange_landed\b/.test(e.condition ?? ""))) return null;
  return [...graph.nodes.values()].find((n) => n.type === "exit" && !n.stop && !n.segment_exit) ?? null;
}

// Human gate edges use the selected key to find the right target
export function resolveHumanGateTarget(
  node: WorkflowNode,
  graph: WorkflowGraph,
  context: Record<string, string>
): WorkflowNode | null {
  if (node.type !== "human") return null;
  const target = context["human.gate.target"];
  if (target && graph.nodes.has(target)) {
    // Clear for next gate
    delete context["human.gate.target"];
    return graph.nodes.get(target)!;
  }
  return null;
}
