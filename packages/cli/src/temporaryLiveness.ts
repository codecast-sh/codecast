// Does an agent still hold a deleted temporary session on this machine?
//
// Three signs, each for the agents that leave it:
//   - Claude registers its process under <config dir>/sessions (claudeSessionProcessAlive).
//   - Any agent that takes the session id on its command line (`claude --resume <id>`,
//     `codex resume <id>`) shows it in `ps`.
//   - A Codex app-server thread that the daemon registered (app-server-threads.json, which
//     the daemon rewrites on every change) is resumed by the daemon from its rollout, and
//     never shows the id in `ps`. A registered thread holds its rollout until the record
//     ages out.
// OpenCode's process never carries its id: a recent write in its store is the sign, and
// that check sits with the delete (temporaryOpencode.ts).

import * as fs from "node:fs";

export interface LivenessDeps {
  /** A Claude process registered for the session. */
  claudeAlive: (sessionId: string) => boolean;
  /** Every process's command line, one per line. */
  psLines: () => Promise<string>;
  /** The daemon's record of the Codex app-server threads it holds. */
  codexRegistryFile: () => string;
}

/** The thread ids in the daemon's app-server record, lowercased. An unreadable record holds none. */
export function registeredCodexThreads(file: string): Set<string> {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, { threadId?: unknown } | null>;
    return new Set(Object.values(raw ?? {}).flatMap((r) => (typeof r?.threadId === "string" ? [r.threadId.toLowerCase()] : [])));
  } catch { return new Set(); }
}

export function createIsRunning(deps: LivenessDeps): (sessionId: string) => Promise<boolean> {
  return async (sessionId) => {
    if (deps.claudeAlive(sessionId)) return true;
    if (registeredCodexThreads(deps.codexRegistryFile()).has(sessionId.toLowerCase())) return true;
    return (await deps.psLines()).includes(sessionId);
  };
}
