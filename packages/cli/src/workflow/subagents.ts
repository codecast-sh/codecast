// A flow's subagents (flows.md FL12): nodes with `subagent_of=<station>`, helpers that station's session may start.
// Their naming, shared by the parser's checks and the station brief (nodePrompt.ts), and the files a run keeps of them.
import * as fs from "fs";
import * as path from "path";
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

/** Each subagent's instructions as a file in the run's directory, for a session started without them (a resume, another client); returns them. */
export function writeSubagentFiles<T extends { name: string; prompt: string }>(runDir: string | undefined, subagents: T[]): T[] {
  if (!runDir || !subagents.length) return subagents;
  fs.mkdirSync(path.join(runDir, "subagents"), { recursive: true });
  for (const s of subagents) fs.writeFileSync(path.join(runDir, "subagents", `${s.name}.md`), `${s.prompt}\n`);
  return subagents;
}
