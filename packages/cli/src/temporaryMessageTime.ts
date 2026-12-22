// When the last message of a local transcript was written, read from the file itself.
//
// A file's mtime moves for rows that hold no work: Claude writes `last-prompt`, `cost-state` and summary rows
// on exit, Codex writes `turn_context` and `event_msg` rows after its last item. Only a message row (a Claude
// `user` or `assistant` row, a Codex `response_item`) is work the server could have missed, so the cleanup
// compares the newest of those with the session's expiry. Only the tail of the file is read, in one bounded
// read, and a file with no readable message timestamp gives null: the caller falls back to its mtime.

import * as fs from "node:fs";

export type TranscriptKind = "claude" | "codex";

/** The most of a file's end that is read. A row cut by the start of this window is skipped. */
export const TAIL_BYTES = 4 * 1024 * 1024;

const isMessageRow = (kind: TranscriptKind, entry: { type?: unknown }) =>
  kind === "claude" ? entry.type === "user" || entry.type === "assistant" : entry.type === "response_item";

/** The newest message timestamp (ms) in the tail of `file`, or null when none can be read. Never follows a symlink. */
export function newestMessageTime(file: string, kind: TranscriptKind): number | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, start + read);
      if (n <= 0) break;
      read += n;
    }
    let text = buf.subarray(0, read).toString("utf8");
    if (start > 0) {
      const cut = text.indexOf("\n");
      text = cut < 0 ? "" : text.slice(cut + 1);
    }
    let newest: number | null = null;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let entry: { type?: unknown; timestamp?: unknown };
      try { entry = JSON.parse(line); } catch { continue; }
      if (!entry || typeof entry !== "object" || !isMessageRow(kind, entry) || typeof entry.timestamp !== "string") continue;
      const at = Date.parse(entry.timestamp);
      if (Number.isFinite(at) && (newest === null || at > newest)) newest = at;
    }
    return newest;
  } catch {
    return null;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* nothing to do */ }
  }
}
