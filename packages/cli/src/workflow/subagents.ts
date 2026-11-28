// A flow's subagents (flows.md FL12): nodes with `subagent_of=<station>`, helpers that station's session may start.
// Pure naming, shared by the parser's checks and the station brief (nodePrompt.ts).
import { SEGMENT_SEP } from "@codecast/shared/contracts/flowPool";
import type { WorkflowGraph, WorkflowNode } from "./types";

/** The subagent that writes a station's decision: it reads the base presenter (presenter.md) before its own prompt. */
export const PRESENTER_SUBAGENT = "presenter";

/** The name a session calls a subagent node by: its id inside its segment, in Claude's agent-name form. */
export function subagentName(id: string): string {
  const at = id.lastIndexOf(SEGMENT_SEP);
  return (at < 0 ? id : id.slice(at + SEGMENT_SEP.length)).replace(/_/g, "-");
}

/** The subagent nodes a station's session may start, in the order the flow declares them. */
export function subagentNodesOf(node: Pick<WorkflowNode, "id">, graph: WorkflowGraph): WorkflowNode[] {
  return [...graph.nodes.values()].filter((n) => n.subagent_of === node.id);
}
