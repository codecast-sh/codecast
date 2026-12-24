/**
 * Where Antigravity CLI (`agy`) keeps a conversation on disk, as pure path
 * functions with no parser behind them, so the watcher and the scan worker can
 * use them without loading the transcript parser.
 *
 *   ~/.gemini/antigravity-cli/brain/<uuid>/.system_generated/logs/transcript_full.jsonl
 *   ~/.gemini/antigravity-cli/conversation_summaries.db  (workspace_uris per conversation)
 */

/** The conversation uuid a transcript path belongs to:
 *  …/<uuid>/.system_generated/logs/transcript_full.jsonl (under brain/ in a real
 *  install; callers check the root). Anything else (transcript.jsonl, a chunk
 *  file, a non-uuid directory) is refused, which also keeps a crafted directory
 *  name out of the resume command. */
export function antigravitySessionIdFromPath(filePath: string): string | null {
  const parts = filePath.split(/[\\/]/);
  const n = parts.length;
  if (n < 4) return null;
  if (parts[n - 1] !== "transcript_full.jsonl" || parts[n - 2] !== "logs" || parts[n - 3] !== ".system_generated") return null;
  const id = parts[n - 4]!;
  return ANTIGRAVITY_CONVERSATION_ID_RE.test(id) ? id : null;
}

export const ANTIGRAVITY_CONVERSATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Files a live `agy` process holds open while running `sessionId` (measured
 *  via lsof on agy 1.5.23: presence/<uuid>.lock and conversations/<uuid>.db).
 *  Used to find a fresh (non-resumed) agy process whose argv carries no id. */
export function antigravityOpenFileCandidates(sessionId: string, home: string): string[] {
  if (!home || !ANTIGRAVITY_CONVERSATION_ID_RE.test(sessionId)) return [];
  const dataDir = `${home.replace(/[\\/]+$/, "")}/.gemini/antigravity-cli`;
  return [
    `${dataDir}/presence/${sessionId}.lock`,
    `${dataDir}/conversations/${sessionId}.db`,
  ];
}

/** The conversation uuid named by any per-session file `agy` holds open under
 *  ~/.gemini/antigravity-cli/ (presence/<uuid>.lock, conversations/<uuid>.db*,
 *  or brain/<uuid>/...), or null. */
export function antigravitySessionIdFromOpenFile(filePath: string): string | null {
  const fromTranscript = antigravitySessionIdFromPath(filePath);
  if (fromTranscript) return fromTranscript;
  const parts = filePath.split(/[\\/]/);
  const rootIdx = parts.lastIndexOf("antigravity-cli");
  if (rootIdx < 1 || parts[rootIdx - 1] !== ".gemini") return null;
  const bucket = parts[rootIdx + 1];
  const entry = parts[rootIdx + 2];
  if (!bucket || !entry) return null;
  if (bucket === "presence") {
    const m = /^([^/\\]+)\.lock$/.exec(entry);
    return m && ANTIGRAVITY_CONVERSATION_ID_RE.test(m[1]!) ? m[1]! : null;
  }
  if (bucket === "conversations") {
    const m = /^([^/\\]+)\.db(?:-wal|-shm)?$/.exec(entry);
    return m && ANTIGRAVITY_CONVERSATION_ID_RE.test(m[1]!) ? m[1]! : null;
  }
  if (bucket === "brain") {
    return ANTIGRAVITY_CONVERSATION_ID_RE.test(entry) ? entry : null;
  }
  return null;
}

/** agy's per-user data directory, from a transcript path: the parent of brain/. */
export function antigravityDataDirFromTranscript(filePath: string): string | null {
  const parts = filePath.split(/[\\/]/);
  if (!antigravitySessionIdFromPath(filePath) || parts[parts.length - 5] !== "brain") return null;
  return parts.slice(0, parts.length - 5).join("/") || null;
}

/** Runtime state under ~/.gemini/antigravity-cli that must never mirror to cloud hosts. */
export const ANTIGRAVITY_CLI_MIRROR_EXCLUDES: readonly string[] = [
  ".gemini/antigravity-unified-session",
  ".gemini/antigravity-cli/annotations", ".gemini/antigravity-cli/bin", ".gemini/antigravity-cli/brain", ".gemini/antigravity-cli/builtin",
  ".gemini/antigravity-cli/cache", ".gemini/antigravity-cli/cli.log", ".gemini/antigravity-cli/conversations", ".gemini/antigravity-cli/crashes",
  ".gemini/antigravity-cli/daemon", ".gemini/antigravity-cli/history.jsonl", ".gemini/antigravity-cli/implicit", ".gemini/antigravity-cli/installation_id",
  ".gemini/antigravity-cli/jetbox_summaries_proto.pb", ".gemini/antigravity-cli/jetski_state.pbtxt", ".gemini/antigravity-cli/last_check.timestamp",
  ".gemini/antigravity-cli/log", ".gemini/antigravity-cli/media_cas", ".gemini/antigravity-cli/persistent_terminals",
  ".gemini/antigravity-cli/plugin_cli_shims", ".gemini/antigravity-cli/presence", ".gemini/antigravity-cli/telemetry_force_disabled",
  ".gemini/antigravity-cli/updater",
];

/** A workspace_uris value (`["file:///Users/a/My%20Dir"]`) → its first local path. */
export function antigravityCwdFromWorkspaceUris(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  let uris: unknown;
  try {
    uris = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(uris)) return undefined;
  for (const uri of uris) {
    if (typeof uri !== "string" || !uri.startsWith("file://")) continue;
    try {
      const pathname = decodeURIComponent(new URL(uri).pathname);
      if (pathname.startsWith("/")) return pathname;
    } catch {}
  }
  return undefined;
}

/** Extract `(event, command)` pairs from a parsed Antigravity `~/.gemini/config/hooks.json`
 *  document (named top-level hook map -> flat or `{ matcher, hooks }` event arrays). */
export function parseAntigravityHooksDoc(doc: unknown): Array<{ event: string; command: string }> {
  const out: Array<{ event: string; command: string }> = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return out;
  for (const [, spec] of Object.entries(doc as Record<string, unknown>)) {
    if (!spec || typeof spec !== "object" || Array.isArray(spec) || (spec as Record<string, unknown>).enabled === false) continue;
    for (const [event, entries] of Object.entries(spec as Record<string, unknown>)) {
      if (event === "enabled" || !Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const rawHooks = (entry as Record<string, unknown>).hooks;
        const handlers = Array.isArray(rawHooks) ? rawHooks : [entry];
        for (const hook of handlers) {
          if (hook && typeof hook === "object" && typeof (hook as Record<string, unknown>).command === "string") {
            out.push({ event, command: (hook as Record<string, unknown>).command as string });
          }
        }
      }
    }
  }
  return out;
}
