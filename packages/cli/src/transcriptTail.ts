// Readers of a Claude JSONL transcript's tail that ask when and from whom the
// last real (non-system/meta) message came. Moved out of daemon.ts, which
// re-exports them.

// The role of the most recent *real* (non-system/meta) message in a Claude JSONL
// tail, or null if none parses. Mirrors classifyTranscriptTail's role logic so the
// two stay consistent. Used to recover a stuck permission_blocked: an answered
// prompt's tail ends in a USER turn (the AskUserQuestion answer / a permissioned
// tool's tool_result is a type:"user" entry appended after the blocking assistant
// tool_use), while a still-pending prompt ends in the assistant tool_use.
export function transcriptTailLastRealRole(tailContent: string): "user" | "assistant" | null {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; message?: { role?: string } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail) -> skip
    }
    const role = d.message?.role ?? (d.type === "user" || d.type === "assistant" ? d.type : undefined);
    if (role === "user" || role === "assistant") return role;
    // system/meta entry -> keep scanning for the last real message
  }
  return null;
}

// The wall-clock timestamp of the most recent *real* message in a Claude JSONL
// tail (epoch ms), or null when none parses or carries one. Same scan as
// transcriptTailLastRealRole, reading the `timestamp` field real turns carry and
// meta lines don't.
//
// This is the honest "when did anything actually happen" clock, and file mtime is
// NOT: metadata touches rewrite mtime with no new content (2026-08-03 — two
// transcripts whose last real message was 13 days old carried an mtime from that
// morning). Any gate measured in days must use this, not fs.statSync.
export function transcriptTailLastRealTimestamp(tailContent: string): number | null {
  const lines = tailContent.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let d: { type?: string; timestamp?: unknown; message?: { role?: string } };
    try {
      d = JSON.parse(line);
    } catch {
      continue; // partial/corrupt line (mid-write tail) -> skip
    }
    const role = d.message?.role ?? (d.type === "user" || d.type === "assistant" ? d.type : undefined);
    if (role !== "user" && role !== "assistant") continue; // system/meta -> keep scanning
    if (typeof d.timestamp !== "string") return null;
    const ms = Date.parse(d.timestamp);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}
