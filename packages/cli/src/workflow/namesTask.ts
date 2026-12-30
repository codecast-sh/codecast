// A flow may run with no task when it opts in, `takes="change,branch"` (docs/architecture/changes.md CH11), and then
// nothing it runs may name `$task_id`, which is empty. A flow that opts in itself and names one is refused, by `cast
// flow validate` and at a start. A variant that only inherits the opt-in and names one gets a carrier task instead, so
// a repository's own prompts and commands keep working until their owner moves them to `$run_ref`.
import { flowGraphAttr } from "@codecast/shared/contracts/flowPool";
import type { WorkflowGraph } from "./types.js";

type Graph = Pick<WorkflowGraph, "nodes" | "takes" | "goal">;

/** `${task_id:+...}` and `${task_id:-...}` say what a run with no task does instead, so neither counts. */
const unguarded = (text: string): boolean => /\$(?:\{task_id\b|task_id\b)/.test(text.replace(/\$\{task_id:[+-][^}]*\}/g, ""));

/** The flow opted in to running with no task. */
export const optsIntoChange = (graph: Pick<WorkflowGraph, "takes">): boolean => !!graph.takes?.includes("change");

/**
 * What of the flow names `$task_id`: a station by its id, a profile command it calls as `[line.commands] <name>`.
 * Prompts and scripts are read with their included files already in them (parser.ts). `vars`: the line profile's
 * (lineProfileVars, startFacts).
 */
export function namesTask(graph: Graph, vars: Record<string, string> = {}): string[] {
  const found = new Set<string>();
  if (graph.goal && unguarded(graph.goal)) found.add("the goal");
  for (const [id, node] of graph.nodes) {
    const said = Object.values(node).filter((v): v is string => typeof v === "string");
    if (said.some(unguarded)) found.add(id);
    for (const m of said.join("\n").matchAll(/\$\{?line\.commands\.(\w+)/g)) if (unguarded(vars[`line.commands.${m[1]}`] ?? "")) found.add(`[line.commands] ${m[1]}`);
  }
  return [...found];
}

/** Why this flow's own opt-in does not hold, or null: `source` is its file, whose `takes` is its own. */
export function optInRefusal(graph: Graph, source: string, vars?: Record<string, string>): string | null {
  if (!optsIntoChange(graph) || !/\bchange\b/.test(flowGraphAttr(source, "takes") ?? "")) return null;
  const at = namesTask(graph, vars);
  return at.length ? `takes="change" says it runs with no task, but ${at.join(", ")} name${at.length === 1 ? "s" : ""} $task_id: write $run_ref, or say takes="task,branch"` : null;
}

/** Whether a run of it may start with no task: it opted in, and nothing it runs names one. */
export const runsTaskless = (graph: Graph, vars?: Record<string, string>): boolean => optsIntoChange(graph) && !namesTask(graph, vars).length;
