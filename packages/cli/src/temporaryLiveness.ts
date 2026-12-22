// Does an agent still hold a deleted temporary session on this machine?
//
// Four signs, each for the agents that leave it:
//   - Claude registers its process under <config dir>/sessions (claudeSessionProcessAlive).
//   - Any agent that takes the session id on its command line (`claude --resume <id>`,
//     `codex resume <id>`) shows it in `ps`.
//   - A Codex app-server thread that the daemon registered (app-server-threads.json, which
//     the daemon rewrites on every change) is resumed by the daemon from its rollout, and
//     never shows the id in `ps`. A registered thread holds its rollout until the record
//     ages out.
//   - A process that holds the session's file open (`lsof`). A Codex TUI resumed from the
//     picker, or a plain `codex`, carries no id in its args and is not in the app-server
//     record, but it holds its rollout open (the daemon finds such a TUI the same way). The
//     Claude transcript gets the same look. This is checked per file, just before it goes.
// OpenCode's process never carries its id: any `opencode` process makes its sessions busy,
// and so does a recent write in its store (temporaryOpencode.ts).
//
// Every check fails closed: when `ps` or `lsof` cannot answer (missing, timeout, output too
// large), the session counts as held and is tried again later. Leaving a file is cheap, deleting
// one under a running agent is not.

import * as fs from "node:fs";

export interface LivenessDeps {
  /** A Claude process registered for the session. */
  claudeAlive: (sessionId: string) => boolean;
  /** Every process's command line, one per line. Null: `ps` failed, so nothing is known. */
  psLines: () => Promise<string | null>;
  /** The daemon's record of the Codex app-server threads it holds. */
  codexRegistryFile: () => string;
}

/** What `lsof -w -t -- <file>` did. `code` is null when it did not run to an exit (missing, timeout, killed). */
export interface LsofResult {
  code: number | null;
  stdout: string;
  stderr: string;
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
    const lines = await deps.psLines();
    return lines === null || lines.includes(sessionId);
  };
}

/** Any `opencode` process, or `ps` that cannot say. OpenCode's args never carry a session id, so one running process holds every session in doubt. */
export function createOpencodeRunning(deps: Pick<LivenessDeps, "psLines">): () => Promise<boolean> {
  return async () => {
    const lines = await deps.psLines();
    return lines === null || /(^|[\s/\\])opencode(\.exe)?(\s|$)/m.test(lines);
  };
}

/** Whether a process holds `file` open. True also when `lsof` cannot tell: only a clean "nothing has it" (exit 1, no output) frees the file. */
export function createFileHeld(lsof: (file: string) => Promise<LsofResult>): (file: string) => Promise<boolean> {
  return async (file) => {
    let result: LsofResult;
    try { result = await lsof(file); } catch { return true; }
    if (result.code === 0) return result.stdout.trim().length > 0;
    return !(result.code === 1 && !result.stdout.trim() && !result.stderr.trim());
  };
}
