// Where a session already lives: the folder stored with its pin, else the cwd its
// transcript records. A pinned session may be resumed or switched in that folder
// whatever the rules say by now, and in no other folder its server does not own.
//
// Transcripts are read for Claude sessions (the projects directories of every
// config dir). A session with neither a stored folder nor a transcript here has no
// recorded folder, so a resume of it is held to the rules like a new session.

import * as fs from "node:fs";
import * as path from "node:path";
import { claudeProjectsDirsAsync } from "../claudeConfigDirs.js";
import { extractCwd } from "../parser.js";
import { namedBy, placementRefusal, readsRecorded, type CommandLike } from "./attribute.js";
import type { ServerLedger } from "./ledger.js";
import { DEFAULT_SERVER } from "./rules.js";
import type { AttributionContext } from "./attribute.js";

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const HEAD_BYTES = 256 * 1024;

/** The cwd a Claude transcript records for `sessionId`, or undefined when no transcript of it is under `home`. */
export async function transcriptCwd(sessionId: string, home: string): Promise<string | undefined> {
  if (!SAFE_ID.test(sessionId)) return undefined;
  for (const dir of await claudeProjectsDirsAsync(home).catch(() => [] as string[])) {
    let slugs: string[];
    try { slugs = await fs.promises.readdir(dir); } catch { continue; }
    for (const slug of slugs) {
      const file = path.join(dir, slug, `${sessionId}.jsonl`);
      let handle: fs.promises.FileHandle | undefined;
      try {
        handle = await fs.promises.open(file, "r");
        const buf = Buffer.alloc(HEAD_BYTES);
        const { bytesRead } = await handle.read(buf, 0, HEAD_BYTES, 0);
        const cwd = extractCwd(buf.subarray(0, bytesRead).toString("utf-8"), { quiet: true });
        if (cwd) return cwd;
      } catch { /* not in this project folder */ } finally { await handle?.close().catch(() => {}); }
    }
  }
  return undefined;
}

/** The folders `ids` (sessions or conversations) were placed in: what their pins stored, else their transcripts' cwd (for a conversation, its sessions' via `sessionsOf`). */
export async function recordedFolders(ledger: Pick<ServerLedger, "folderOf">, ids: readonly string[], home: string, sessionsOf?: (conversationId: string) => readonly string[]): Promise<string[]> {
  const found = new Set<string>();
  for (const id of ids) { const stored = ledger.folderOf(id); if (stored) found.add(stored); }
  if (found.size > 0) return [...found];
  for (const id of ids.flatMap((i) => [i, ...(sessionsOf?.(i) ?? [])])) {
    const cwd = await transcriptCwd(id, home);
    if (cwd) found.add(cwd);
  }
  return [...found];
}

/** What attributionRefusal needs of the command's own session's folders, read before it asks (it is synchronous). Nothing for a command that does not read them. */
export async function recordedFor(ledger: Pick<ServerLedger, "folderOf">, cmd: CommandLike, home: string, sessionsOf?: (conversationId: string) => readonly string[]): Promise<string[]> {
  return readsRecorded(cmd) ? recordedFolders(ledger, namedBy(cmd).own, home, sessionsOf) : [];
}

/**
 * Why a session of `conversationId` may not run in `cwd`, a folder a daemon resolved after the command was
 * admitted (a foreign path mapped under home, a convention, a clone, a regenerated transcript's checkout), or
 * null. The server is the conversation's (the default's for one nobody pinned) and must own the folder, unless
 * it is the folder the session already lives in.
 */
export async function resolvedFolderRefusal(
  base: Omit<AttributionContext, "recorded">,
  conversationId: string | undefined,
  cwd: string,
  command: string,
  sessionsOf?: (conversationId: string) => readonly string[],
): Promise<string | null> {
  const server = (conversationId ? base.ledger.serverOf(conversationId) : undefined) ?? DEFAULT_SERVER;
  const cmd = { command };
  const ledger = base.ledger as Pick<ServerLedger, "serverOf" | "folderOf">;
  if (!placementRefusal(base, server, cwd, cmd)) return null;
  const recorded = conversationId ? await recordedFolders(ledger, [conversationId], base.home, sessionsOf) : [];
  return placementRefusal({ ...base, recorded }, server, cwd, cmd);
}
