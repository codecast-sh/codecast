// Is an agent alive in this tmux session: yes, no, or this machine could not
// tell. The third answer matters under load. At load 700 on 16 cores
// (2026-11-08, jx751p3) tmux and ps calls hit their 3s timeouts, and reading
// each timeout as "dead" dropped a live session's cached target. Delivery then
// fell through to the AppleScript path, which cannot type into a tmux pane, and
// every retry failed the same way while the agent sat idle in its pane.

/** What one probe of a tmux session saw. `null` means the probe got no answer. */
export interface TmuxLivenessFacts {
  /** list-panes: the session's pane pid, "gone" when tmux said the session does not exist. */
  panePid: number | "gone" | null;
  /** The agent pid found in the pane's tree, "absent" when every process answered and none is an agent. */
  agent: number | "absent" | null;
  /** The last lines of the pane, or null when capture-pane got no answer. */
  pane: string | null;
}

// The input line of a live agent's composer (Claude's ❯, Codex's ›).
const COMPOSER_PROMPT_LINE = /^\s*(?:│\s*)?[❯›](?:\s|$)/;

/**
 * A pane that shows the agent has exited, whatever the process tree says.
 * Only what sits below the agent's last composer line counts: everything above
 * it is the agent's own transcript, and its prose says "exited with", "panic:"
 * or "core dumped" as often as a crash does. Reading that prose as an exit
 * marked a live agent dead (jx7bsxm9arek wrote "runs exited within seconds"),
 * and the resume that followed was refused because the agent was still there,
 * so the message was held on every retry.
 */
export function paneShowsAgentExited(pane: string): boolean {
  const lines = pane.split("\n");
  let start = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (COMPOSER_PROMPT_LINE.test(lines[i]!)) { start = i + 1; break; }
  }
  const below = lines.slice(start).join("\n");
  return /Resume this session with:/i.test(below)
    || /Segmentation fault|\bpanic:|SIGABRT|core dumped|\bexited with\b/.test(below)
    || /-(?:ba)?sh:.*(?:No such file|command not found)/.test(below);
}

export function classifyTmuxLiveness(f: TmuxLivenessFacts): boolean | null {
  if (f.panePid === "gone") return false;
  if (f.panePid === null) return null;
  if (f.pane !== null && (!f.pane.trim() || paneShowsAgentExited(f.pane.trim()))) return false;
  if (typeof f.agent === "number") return true;
  // No agent in a tree where every process answered: it exited or crashed.
  if (f.agent === "absent") return false;
  return null;
}
