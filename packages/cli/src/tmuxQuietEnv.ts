// A tmux server whose global environment holds the no-memory flag seeds every pane it opens with the flag and the agents'
// switches that came with it, so an ordinary session launched there would run without memory. The server got them from
// the shell that started it. The daemon clears them at boot (agentEnv.ts cleanTmuxGlobalEnv) and, since a server can
// start later, before it opens a pane for a session. One `show-environment` call, at most once in QUIET_CHECK_MS per
// server, and the clearing calls only when the flag is there. An agent session's own server is started by the daemon
// with its own environment and holds none of this.
import { NO_MEMORY_VARS } from "@codecast/shared/contracts/noMemoryLaunch";
import { quietLeakVars } from "./agentEnv.js";
import { splitServerFlags } from "./tmuxRoute.js";

export const QUIET_CHECK_MS = 10_000;
const checkedAt = new Map<string, number>();

/** The calls that clear a leak, or null when `argv` opens no pane or this server was looked at a moment ago. */
function due(argv: string[], now: number): string[] | null {
  const [server, cmd] = splitServerFlags(argv);
  if (cmd[0] !== "new-session" && cmd[0] !== "new") return null;
  const key = server.join(" ");
  if (now - (checkedAt.get(key) ?? -Infinity) < QUIET_CHECK_MS) return null;
  checkedAt.set(key, now);
  return server;
}

const unsets = (server: string[]) => NO_MEMORY_VARS.map((v) => [...server, "set-environment", "-gu", v]);

/** Before a `new-session`: clear the flag from the server's global environment when it is there. `run` answers a tmux call's text and throws when it fails. */
export function scrubQuietLeakSync(argv: string[], run: (argv: string[]) => string, now = Date.now()): void {
  const server = due(argv, now);
  if (!server) return;
  try {
    if (quietLeakVars(run([...server, "show-environment", "-g"])).length) for (const call of unsets(server)) try { run(call); } catch { /* not set */ }
  } catch { /* no server yet: nothing to clear */ }
}

export async function scrubQuietLeak(argv: string[], run: (argv: string[]) => Promise<string>, now = Date.now()): Promise<void> {
  const server = due(argv, now);
  if (!server) return;
  try {
    if (quietLeakVars(await run([...server, "show-environment", "-g"])).length) for (const call of unsets(server)) try { await run(call); } catch { /* not set */ }
  } catch { /* no server yet: nothing to clear */ }
}

/** For tests: forget when each server was looked at. */
export function forgetQuietChecks(): void {
  checkedAt.clear();
}
