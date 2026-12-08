import type { WorkflowNode } from "./types";

// What the presenter reads when the run comes back to it. The brief it
// gets is the whole station prompt again, about 250 lines on the Line, where
// the reason sits in the middle (`$sent_back`); led by the brief, the return
// read as the same brief re-sent, and 6 of 9 agent noise cases in the Dec 1
// agent-comms sample were that notice. So the reason goes first.
export function presenterReturnBody(context: Record<string, unknown>, brief: string): string {
  const why = String(context["sent_back"] ?? "").replace(/\s+/g, " ").trim();
  const clipped = why.length > 600 ? `${why.slice(0, 600)}…` : why;
  return `The run is back at this station, with you.${clipped ? ` What brought it back: ${clipped}` : ""}\n\nYour brief as it stands now:\n\n${brief}`;
}

export function nodeIcon(node: WorkflowNode): string {
  switch (node.type) {
    case "start": return "◆";
    case "exit": return "■";
    case "human": return "◇";
    case "command": return "▶";
    case "agent": return "◉";
    case "prompt": return "○";
    case "call": return "◇";
    default: return "·";
  }
}
