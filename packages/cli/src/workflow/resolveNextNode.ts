import type { WorkflowEdge, WorkflowGraph, WorkflowNode } from "./types";
import { evalCondition } from "./condition";

export function resolveNextNode(
  graph: WorkflowGraph,
  current: WorkflowNode,
  context: Record<string, string>
): WorkflowNode | null {
  // A gate's labelled edges are its options: only choosing one follows it
  // (resolveHumanGateTarget), never the fallthrough below.
  const outEdges = graph.edges
    .filter(e => e.from === current.id && !(current.type === "human" && e.label))
    .sort((a, b) => (b.weight || 0) - (a.weight || 0));

  // An edge that sends the run back without spending a visit marks the node it names (runNodeLoop reads the mark).
  const follow = (edge: WorkflowEdge): WorkflowNode | null => {
    const node = graph.nodes.get(edge.to) ?? null;
    if (node && edge.free_visit) context[`${edge.free_visit}.free_visit`] = "1";
    return node;
  };

  // First pass: edges with conditions
  const conditional = outEdges.filter(e => e.condition);
  for (const edge of conditional) {
    if (evalCondition(edge.condition!, context)) {
      const node = follow(edge);
      if (node) return node;
    }
  }

  // Second pass: unconditional edges (if no condition matched)
  const unconditional = outEdges.filter(e => !e.condition);
  for (const edge of unconditional) {
    // If there were conditional edges and none matched, skip unconditional
    if (conditional.length > 0) continue;
    const node = follow(edge);
    if (node) return node;
  }

  // If all edges were conditional and none matched, fall through to unconditional
  if (conditional.length > 0) {
    for (const edge of unconditional) {
      const node = graph.nodes.get(edge.to);
      if (node) return node;
    }
  }

  return null;
}
