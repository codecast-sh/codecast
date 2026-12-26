// Does an agent still hold a deleted temporary session on this machine?
//
// Four signs, each for the agents that leave it:
//   - Claude registers its process under <config dir>/sessions (claudeSessionProcessState: a folder or a registration that cannot be read is unknown, so held).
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
// Every check fails closed: when `ps`, `lsof` or an agent record cannot answer (missing, unreadable, timeout, output too
// large), the session counts as held and is tried again later. Leaving a file is cheap, deleting
// one under a running agent is not.

import * as fs from "node:fs";

export interface LivenessDeps {
  /** A Claude process registered for the session, or that cannot be told (an unreadable registry): true both ways. */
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

/** The thread ids in the daemon's app-server record, lowercased. Only a record that is not there (ENOENT) holds none. A record that
 *  cannot be read, does not parse, is not a record or holds an entry with no thread id gives null: the daemon may hold a thread in it, so the answer is "unknown". */
export function registeredCodexThreads(file: string): Set<string> | null {
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); } catch (err) { return (err as NodeJS.ErrnoException)?.code === "ENOENT" ? new Set() : null; }
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return null; }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
  const threads = new Set<string>();
  // A record that names no thread (null, not an object, or no string threadId) may hold any session: unknown, as an unreadable file is.
  for (const r of Object.values(json as Record<string, { threadId?: unknown } | null>)) {
    if (typeof r?.threadId !== "string") return null;
    threads.add(r.threadId.toLowerCase());
  }
  return threads;
}

export function createIsRunning(deps: LivenessDeps): (sessionId: string) => Promise<boolean> {
  // The two registries: a Claude registers under its config dir, and a Codex thread in the daemon's record. Both are read again after `ps`, which can take seconds
  // on a loaded machine: a Claude started from the picker or with --continue has no id in its arguments and shows only in its registration, which a
  // process that came up during `ps` writes after the first read.
  const registered = (sessionId: string): boolean => {
    if (deps.claudeAlive(sessionId)) return true;
    const threads = registeredCodexThreads(deps.codexRegistryFile());
    return threads === null || threads.has(sessionId.toLowerCase());
  };
  return async (sessionId) => {
    if (registered(sessionId)) return true;
    const lines = await deps.psLines();
    return lines === null || lines.includes(sessionId) || registered(sessionId);
  };
}

/** `opencode` anywhere in a process line, in any case (the CLI, `OpenCode.app`, `opencode-cli`, a `.opencode` folder), or `ps` that cannot say.
 *  OpenCode's args never carry a session id, so one running process holds every session in doubt. A line that only mentions the name holds them
 *  too: that is the safe side of a name nobody has confirmed for every install. */
export function createOpencodeRunning(deps: Pick<LivenessDeps, "psLines">): () => Promise<boolean> {
  return async () => {
    const lines = await deps.psLines();
    return lines === null || /opencode/i.test(lines);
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
