import { noTerminal } from "./psTerminal.js";

/**
 * A tmux server, as `ps` shows it: it runs under the command line of the client
 * that started it (or "tmux: server"), in a session of its own with no terminal.
 * An agent whose tool call was the first tmux command on a socket started that
 * server, yet everything anyone opens on the socket lives in it. So it is never
 * part of the agent's tree; the tmux sessions the agent opened there are found
 * by name (sideSessions.ts). A row without a group or terminal column counts as one.
 */
export function isTmuxServerProcess(p: { pid: number; pgid?: number; tty?: string; command?: string }): boolean {
  const command = p.command?.trim() ?? "";
  if (/^tmux: server\b/.test(command)) return true;
  if (!/^(?:\S*\/)?tmux(?:\s|$)/.test(command)) return false;
  return (p.pgid === undefined || p.pgid === p.pid) && (p.tty === undefined || noTerminal(p.tty));
}
