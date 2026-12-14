// ct-109650: between a gate's answer and the card it asks again, the run keeps what sent it back, and the gate hands
// that to the server, which opens the re-asked card with the earlier answer and these lines (convex lib/gateReask.ts).
import { expandPromptVars } from "./nodePrompt";
import type { NodeOutcome, WorkflowGraph, WorkflowNode } from "./types";

const SINCE_ANSWER = "human.gate.since_answer";

/**
 * Keeps, between a gate's answer and the next card, what sent the run back: each segment stop it took (a conflict
 * with main, a review's findings, a Revise) and each command station that failed (an approval the flow would not
 * take), one line each, the last three. A person's answer at a gate starts the list over.
 */
export function noteSinceAnswer(node: WorkflowNode, graph: WorkflowGraph, context: Record<string, string>, outcome: NodeOutcome): void {
  if (node.type === "human") {
    if (outcome !== "failure" && !context["human.gate.no_card"]) delete context[SINCE_ANSWER];
    return;
  }
  const text = node.segment_exit === "stop" && node.stop ? expandPromptVars(node.stop, graph, context)
    : node.type === "command" && outcome === "failure" ? context[`${node.id}.output`] ?? ""
    : "";
  // A line that is only a link (CI's run URL under its heading) points at a finding without saying it, and would push
  // the finding past the card's cut, so it is left out.
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !/^\{"exit"/.test(l) && !/^<?https?:\/\/\S+>?$/.test(l));
  // A line ending in a colon or a markdown heading only introduces what follows ("CI or a review found something:",
  // then the brief's "## The reviewer asked for changes"), so the lines after it are kept with it until one stands on
  // its own: the first finding.
  const end = lines.findIndex((l) => !l.endsWith(":") && !/^#+\s/.test(l));
  const line = lines.slice(0, end === -1 ? lines.length : end + 1).map((l) => l.replace(/^#+\s*/, "")).join(" ").slice(0, 300);
  if (!line) return;
  const kept = (context[SINCE_ANSWER] ? context[SINCE_ANSWER].split("\n") : []).filter((l) => l !== line);
  context[SINCE_ANSWER] = [...kept, line].slice(-3).join("\n");
}

/** The gate payload's part: the lines kept since the last answer, when there are any. */
export function reaskSince(context: Record<string, string>): { reask_since?: string[] } {
  return context[SINCE_ANSWER] ? { reask_since: context[SINCE_ANSWER].split("\n") } : {};
}

/** The payload for a backend from before `reask_since`, which refuses the call whole. */
export function withoutReask<T extends { reask_since?: string[] }>(payload: T): Omit<T, "reask_since"> {
  const { reask_since: _since, ...older } = payload;
  return older;
}
