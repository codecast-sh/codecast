import { descendantRows, type ProcRow } from "./processTable.js";
import { argvSessionId } from "./sessionProcessMatcher.js";

/**
 * The process in this pane that IS the agent, or null when nothing there
 * proves it. Either the pane's own process names the session on its command
 * line, or the pane holds exactly one other process and that one names it —
 * the shape the daemon creates, since it starts an agent inside a login shell.
 *
 * Exactly one is the point. A pane running a second thing is a pane somebody
 * is using, and the park kills the whole pane, so anything ambiguous refuses.
 */
export function resolveAgentPid(
  procs: ProcRow[],
  panePid: number,
  paneCommand: string,
  sessionId: string,
): number | null {
  if (argvSessionId(paneCommand) === sessionId) return panePid;
  // The shell's own children, not its whole tree: the agent's MCP servers and
  // tool shells are the agent's, and counting them refused every pane whose
  // agent had started one (2026-10-01: all six legacy panes the fleet
  // migration picked, and the hibernation pass's argv-session-mismatch skips).
  const under = descendantRows(procs, panePid).filter((p) => p.ppid === panePid);
  if (under.length !== 1) return null;
  return argvSessionId(under[0].command) === sessionId ? under[0].pid : null;
}
