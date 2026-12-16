// A station's agent that never starts. Before this, a refused spawn at the line's Implement, which routes only on its
// handoff, returned a bare failure and ended ct-111637 on "no outgoing edge from implement".
import { c } from "../colors.js";
import { isLoadShed } from "../cliHttp.js";
import type { WorkflowGraph, WorkflowNode } from "./types";

/** How long a station waits before each resend of a spawn the backend shed for its load: about two minutes in all.
 *  Tests shorten them. */
export const spawnShedWaits: { ms: readonly number[] } = { ms: [5_000, 15_000, 30_000, 60_000] };

/**
 * Send a station's spawn, and again after each wait while the backend sheds it for its load (cliHttp isLoadShed): a
 * shed call never ran, so even a create can be sent again, as cliFetch sends a lost write race again. Any other refusal
 * is a decision (a cap, a paused role) or may have landed, and is not.
 */
export async function spawnPastShed<T extends { conversation_id?: string }>(
  send: (refused: (why: string) => void) => Promise<T | null>,
  nodeId: string,
  waits: readonly number[] = spawnShedWaits.ms,
): Promise<{ spawned: T | null; refused: string }> {
  let refused = "";
  let spawned = await send((why) => { refused = why; });
  for (const wait of waits) {
    if (spawned?.conversation_id || !isLoadShed(refused)) break;
    console.log(`${c.yellow}  the backend shed ${nodeId}'s spawn for its load; trying again in ${Math.round(wait / 1000)}s${c.reset}`);
    await new Promise((r) => setTimeout(r, wait));
    refused = "";
    spawned = await send((why) => { refused = why; });
  }
  return { spawned, refused };
}

/**
 * A station whose agent never started gave no answer: a handoff or verdict the task reads is an earlier hand's. So it
 * routes on no edge that asks for one (`unstartedGraph`); an edge for a station that said nothing (Prove's "no proof")
 * still takes it. With no such edge the run stops with its words named for it (`unstartedReason`), which the server
 * reads as a start that never happened and resumes on its own when the cause was the backend's (lineWords
 * machineDeathOf).
 */
export function couldNotStart(node: WorkflowNode, context: Record<string, string>, why: string): "failure" {
  context["last_error"] = why;
  context["station_unstarted"] = node.id;
  console.log(`  ${c.red}✗ ${why}${c.reset}`);
  return "failure";
}

/** Whether the station the run routes from never started; its mark is spent either way. */
export function takeUnstarted(context: Record<string, string>, nodeId: string): boolean {
  const was = context["station_unstarted"] === nodeId;
  delete context["station_unstarted"];
  return was;
}

/** The graph a station that never started routes on: none of its edges that ask for the hand's answer. */
export function unstartedGraph(graph: WorkflowGraph, nodeId: string): WorkflowGraph {
  return { ...graph, edges: graph.edges.filter((e) => e.from !== nodeId || !/\b(handoff|review_verdict)\b/.test(e.condition ?? "")) };
}

/** Why the run stopped at a station that never started, named for it as a fan-out names its branch. */
export const unstartedReason = (node: WorkflowNode, error: string) => `${node.label || node.id}: ${error}`;
