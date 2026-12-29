// When the last work in a local transcript was written, read from the file itself.
//
// A file's modified time moves for rows that hold no work: Claude writes `last-prompt`, `cost-state` and summary rows
// on exit, Codex writes `turn_context` and `event_msg` rows after its last item. Only a message is work the server could
// have missed, so the cleanup compares the newest message with the session's expiry.
//
// The rule is turned around from "count these types": EVERY row counts as a message except the types known to hold
// no work (below), so a type nobody has seen keeps the file. The known types come from what parser.ts turns into
// messages. Claude: `user`, `human`, `assistant`, `system`, `attachment` (a queued prompt is `queued_command`) and
// `queue-operation` all can, so none is listed. Codex: every `response_item`, and an `event_msg` whose `task_complete`
// has an error. What is listed is only what Claude and Codex write on exit and the parser reads as no message.
//
// Only the tail of the file is read, in one bounded read. A row in it that does not parse (the last one, half written, included)
// or a counted row without a valid timestamp is work whose time is unknown (except a Claude row of a type the parser does not read that carries no
// timestamp field at all: those are its own bookkeeping, see lastWorkTime): the file's modified time counts too, and the
// later of that and the newest message time stands. A file with no message time at all is judged by its modified time.

import * as fs from "node:fs";
import { parseCodexSessionFile, parseSessionFile } from "./parser.js";

export type TranscriptKind = "claude" | "codex";

/** The most of a file's end that is read. A row cut by the start of this window is skipped. */
export const TAIL_BYTES = 4 * 1024 * 1024;

/** The Claude row types parser.ts (extractMessages, which parseSessionFile calls) reads, and so may turn into a message. `temporaryMessageTime.test.ts` reads the parser's own source
 *  and fails when this list differs from it, so a type the parser learns later cannot stay skipped below. A `human` row is a `user` row of the old format. */
export const CLAUDE_PARSED_TYPES: readonly string[] = ["user", "human", "assistant", "system", "attachment", "queue-operation"];
const PARSED = new Set(CLAUDE_PARSED_TYPES);

/** Claude rows that hold no work: the prompt echo, cost and summary rows and the title and snapshot rows it writes around a session. */
const CLAUDE_NO_WORK = new Set(["last-prompt", "cost-state", "summary", "file-history-snapshot", "ai-title", "custom-title"]);
/** Codex rows that hold no work. */
const CODEX_NO_WORK = new Set(["session_meta", "turn_context"]);
/** Codex `event_msg` payloads that hold no work. A `task_complete` with an error does (parser.ts turns it into a message). */
const CODEX_NO_WORK_EVENTS = new Set(["token_count", "task_started", "task_complete"]);

type Row = { type?: unknown; timestamp?: unknown; payload?: unknown };

function holdsNoWork(kind: TranscriptKind, row: Row): boolean {
  if (typeof row.type !== "string") return false;
  if (kind === "claude") return CLAUDE_NO_WORK.has(row.type);
  if (CODEX_NO_WORK.has(row.type)) return true;
  if (row.type !== "event_msg") return false;
  const payload = row.payload;
  if (typeof payload !== "object" || payload === null) return false;
  const { type, error } = payload as { type?: unknown; error?: unknown };
  return typeof type === "string" && CODEX_NO_WORK_EVENTS.has(type) && !(type === "task_complete" && error);
}

/** The last bytes of `file` as whole rows, or null when it cannot be read. Never follows a symlink. A row the window cuts is dropped,
 *  and the first row is dropped only when the window really starts inside the file and not on a row's first byte. */
function tailRows(file: string): string | null {
  let fd: number | null = null;
  try {
    // O_NONBLOCK: opening a named pipe must not wait for a writer. A pipe or a folder then fails on the read and is judged by its time.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    const start = Math.max(0, stat.size - TAIL_BYTES);
    // One byte before the window tells whether it opens on a row boundary.
    const from = start > 0 ? start - 1 : 0;
    const buf = Buffer.alloc(stat.size - from);
    let read = 0;
    while (read < buf.length) {
      const n = fs.readSync(fd, buf, read, buf.length - read, from + read);
      if (n <= 0) break;
      read += n;
    }
    let body = buf.subarray(0, read);
    // Drop everything up to the first newline: a row the window cut, or (when the byte before the window is the newline that ends a row)
    // nothing but that newline, so a window that opens on a row's first byte keeps the row.
    if (start > 0) {
      const cut = body.indexOf(0x0a);
      body = cut < 0 ? body.subarray(body.length) : body.subarray(cut + 1);
    }
    return body.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* nothing to do */ }
  }
}

/** The time (ms) after which the transcript holds work, to compare with the session's expiry: the newest message, and the file's modified
 *  time too when a row cannot be read or dated, when no message time can be found, or when the file cannot be read at all. */
export function lastWorkTime(file: string, kind: TranscriptKind, mtimeMs: number): number {
  const text = tailRows(file);
  if (text === null) return mtimeMs;
  let newest: number | null = null;
  let unknown = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let row: Row;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) { unknown = true; continue; }
      row = parsed as Row;
    } catch { unknown = true; continue; }
    if (holdsNoWork(kind, row)) continue;
    // Claude also writes rows of its own bookkeeping with no time at all (`session-owner`, `tools-used`, `mode`, `agent-name`, ...). A row
    // of a type the parser reads as no message, with no `timestamp` field, holds no work the server could have missed, and must not bring
    // the file's modified time in: that time moves on every exit write, so an agent that was open at the expiry would never be cleaned up.
    // Anything else undated (a type the parser reads, a row with no string type) is work of unknown time, and a timestamp that is
    // present but not a date is too. An unknown type WITH a valid timestamp counts by that time, below.
    if (kind === "claude" && typeof row.type === "string" && !PARSED.has(row.type) && !Object.hasOwn(row, "timestamp")) continue;
    const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    if (Number.isFinite(at)) { if (newest === null || at > newest) newest = at; } else unknown = true;
  }
  return newest === null || unknown ? Math.max(newest ?? 0, mtimeMs) : newest;
}

/** Whether the transcript holds the message the server names as the last one it held, and no work after it. The daemon sends a transcript in
 *  file order and moves on only once the server took the rows, so this is evidence about THIS file: a copy of the session on another machine,
 *  or the transcript of an id the session left, ends in a message the server never named and answers false. There is no time allowance: a
 *  message one second later is work the server may not have. Rows the parser turns into no message (a hook's or a turn's bookkeeping) are not
 *  work. A row that cannot be parsed, a prompt still queued, a dated row of an unknown type, and a last message outside the tail answer false. */
export function endsAtMessage(file: string, kind: TranscriptKind, uuid: string): boolean {
  const text = tailRows(file);
  if (text === null) return false;
  const lines = text.split("\n").filter((line) => line.trim());
  try {
    const rows = lines.map((line) => JSON.parse(line) as Row & { uuid?: unknown; operation?: unknown });
    if (kind === "codex") {
      const last = parseCodexSessionFile(text).at(-1);
      if (!last || last.uuid !== uuid) return false;
      // Codex rows carry no id of their own to look for, so the rows after the message are the ones dated after it: only bookkeeping may be.
      return rows.every((row) => holdsNoWork(kind, row) || (typeof row.timestamp === "string" && Date.parse(row.timestamp) <= last.timestamp));
    }
    const at = rows.findLastIndex((row) => row.uuid === uuid);
    if (at < 0) return false;
    // Parsed from the message on, so a row whose meaning hangs on the one before it is read as the daemon reads it.
    const messages = parseSessionFile(lines.slice(at).join("\n"));
    if (messages.length !== 1 || messages[0].uuid !== uuid) return false;
    return rows.slice(at + 1).every((row) => {
      if (holdsNoWork(kind, row)) return true;
      if (typeof row.type !== "string") return false;
      if (row.type === "queue-operation") return row.operation !== "enqueue";
      return PARSED.has(row.type) || !Object.hasOwn(row, "timestamp");
    });
  } catch { return false; }
}
