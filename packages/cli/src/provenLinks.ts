import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "./config/configDir.js";
import type { TranscriptKind } from "./temporaryMessageTime.js";

// The links of a session id to a conversation that this machine KNOWS, as opposed to the ones conversations.json merely holds. The cleanup of a
// deleted temporary session (temporaryCleanup.ts) deletes a transcript only for an id written down here for the conversation the server purged:
// no entry, an entry for another conversation and a file that cannot be read all leave the transcript where it is.
//
// An entry is written in one case only: the daemon gave the id to the agent on its command line (`claude --session-id`) when it started the
// conversation's pane, and no transcript for that id began before the start (recordAssignedLink). Nothing is seeded from conversations.json,
// and no match by pane, folder, time or process ever writes one: a session a person resumes in the pane, or begins in another terminal, cannot
// be told apart from the one the daemon started, so a link found that way is a guess.
//
// Writing an entry never blocks, delays or changes a link: the map lives in memory and is written to disk two seconds after the last change,
// atomically, and a write that fails is logged once and the changes are dropped (so the file is kept later, never deleted on a record the disk
// does not hold). An entry goes when the cleanup has dealt with the session, when its id is linked to another conversation, and after KEEP_MS,
// so the file holds only the sessions that can still be purged.
const FILE = "proven-links.json";
/** A tombstone older than this is not acted on: its files stay. */
export const KEEP_MS = 60 * 24 * 60 * 60 * 1000;
const FLUSH_MS = 2000;
/** A link written this recently may not have reached conversations.json yet (the link is made after the match), so a save does not judge it. */
const FRESH_MS = 60 * 1000;

interface Entry { conversation: string; at: number }
interface Memo { file: string; sig: string; map: Record<string, Entry>; unreadable: boolean; dirty: boolean; timer?: ReturnType<typeof setTimeout> }
let memo: Memo | null = null;
let warned = false;

const signature = (file: string): string => { try { const s = fs.statSync(file); return `${s.size}:${s.mtimeMs}`; } catch { return "none"; } };

function load(): Memo {
  const file = path.join(defaultConfigDir(), FILE);
  if (memo && memo.file === file && (memo.dirty || memo.sig === signature(file))) return memo;
  if (memo?.timer) clearTimeout(memo.timer);
  const next: Memo = { file, sig: signature(file), map: {}, unreadable: false, dirty: false };
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) next.unreadable = true;
    else for (const [id, value] of Object.entries(parsed)) {
      const entry = value as Partial<Entry> | null;
      if (entry && typeof entry.conversation === "string" && entry.conversation && typeof entry.at === "number") next.map[id] = { conversation: entry.conversation, at: entry.at };
      else { next.unreadable = true; next.map = {}; break; }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") next.unreadable = true;
  }
  return (memo = next);
}

function schedule(m: Memo): void {
  m.dirty = true;
  if (m.timer) return;
  m.timer = setTimeout(() => flushProvenLinks(), FLUSH_MS);
  m.timer.unref?.();
}

/** Write the pending changes now. Atomic, so a reader never sees half a file. Never throws. */
export function flushProvenLinks(now = Date.now()): void {
  const m = memo;
  if (!m?.dirty) return;
  if (m.timer) clearTimeout(m.timer);
  m.timer = undefined;
  try {
    for (const [id, entry] of Object.entries(m.map)) if (now - entry.at > KEEP_MS) delete m.map[id];
    const tmp = `${m.file}.${process.pid}.tmp`;
    fs.mkdirSync(path.dirname(m.file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(m.map), { mode: 0o600 });
    fs.renameSync(tmp, m.file);
    m.dirty = false;
    m.unreadable = false;
    m.sig = signature(m.file);
  } catch (err) {
    memo = null; // what the disk holds is the truth: a link that could not be written is not one
    if (!warned) {
      warned = true;
      void import("./temporaryCleanup.js").then((c) => c.appendCleanupLog(`could not write ${FILE}, so the files of those sessions stay: ${(err as Error)?.message ?? err}`)).catch(() => {});
    }
  }
}

/** Write down that this machine knows the id belongs to the conversation. Never throws, never waits: the link it is for does not depend on it. A file
 *  that cannot be read is replaced by a fresh one, which only means the files of the sessions it held stay. */
export function recordProvenLink(sessionId: string, conversationId: string, now = Date.now()): void {
  try {
    const m = load();
    if (m.map[sessionId]?.conversation === conversationId) return;
    m.map[sessionId] = { conversation: conversationId, at: now };
    schedule(m);
  } catch { /* the link goes on without it */ }
}

/** The session's files have been dealt with: the entry has done its work. */
export function forgetProvenLink(sessionId: string): void {
  try {
    const m = load();
    if (!Object.hasOwn(m.map, sessionId)) return;
    delete m.map[sessionId];
    schedule(m);
  } catch { /* the entry goes with the next purge of old ones */ }
}

/** Whether this machine knows the id belongs to the conversation. "unreadable": the file is there and cannot be read. */
export function provenLinkState(sessionId: string, conversationId: string, now = Date.now()): "proven" | "none" | "unreadable" {
  try {
    const m = load();
    if (m.unreadable) return "unreadable";
    const entry = m.map[sessionId];
    return entry?.conversation === conversationId && now - entry.at <= KEEP_MS ? "proven" : "none";
  } catch { return "unreadable"; }
}

/** How much of a transcript's head is read to date it, how far ahead of this machine's clock a row may be dated before the dating is unclear,
 *  and how long before the recorded start a row may be dated (the start is taken after the command is typed into the pane). */
const HEAD_BYTES = 256 * 1024;
const CLOCK_SLACK_MS = 5 * 60 * 1000;
const START_SLACK_MS = 30 * 1000;

/** The rows a transcript may open with before its first dated row, by the kind of transcript: the header and bookkeeping rows an agent writes
 *  around a session, none of which carries anyone's work (what Claude opens a file with: the session owner and route, the tools and cost rows,
 *  the title and summary rows, the snapshot and the mode rows). A row of any other kind with no time there is of unknown age, and a Codex
 *  rollout has none. */
const HEADER_ROWS: Record<TranscriptKind, ReadonlySet<string>> = {
  claude: new Set(["session-owner", "api-request-route", "atis-latch", "tools-used", "derived-from", "cost-state", "data-flow-incomplete", "data-flow-records", "file-history-snapshot", "last-prompt", "summary", "ai-title", "custom-title", "mode", "permission-mode", "agent-name"]),
  codex: new Set(),
};

/** Whether the transcript itself began after `startedAt` (when the daemon started the conversation's agent): every dated row of its head is at
 *  or after it, and there is one. A session resumed there, a fork and a compaction all carry older rows, so one old row says no. A row with no
 *  time before the first dated one must be a header or bookkeeping row (HEADER_ROWS), since a conversation row with no time is of unknown age
 *  and may sit in front of the rows of a resumed session. A file that cannot be read, a
 *  row that does not parse or is not an object, a date that does not parse, a date ahead of this machine's clock, no dated row at all and an
 *  unknown start all say no too: what is unclear is not proof. */
export function transcriptBeganAfter(file: string | undefined, startedAt: number | undefined, kind: TranscriptKind, now = Date.now()): boolean {
  if (!file || typeof startedAt !== "number" || !Number.isFinite(startedAt) || startedAt <= 0) return false;
  let text: string;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(HEAD_BYTES);
      text = buf.subarray(0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0)).toString("utf-8");
    } finally { fs.closeSync(fd); }
  } catch { return false; }
  const lines = text.split("\n");
  lines.pop(); // the row the read stopped inside, or the one being written
  let dated = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let row: { type?: unknown; timestamp?: unknown; payload?: { timestamp?: unknown } | null };
    try { row = JSON.parse(line); } catch { return false; }
    if (typeof row !== "object" || row === null || Array.isArray(row)) return false;
    const stamps = [row.timestamp, row.payload?.timestamp].filter((stamp) => stamp !== undefined);
    if (stamps.length === 0 && dated === 0 && !(typeof row.type === "string" && HEADER_ROWS[kind].has(row.type))) return false;
    for (const stamp of stamps) {
      const at = typeof stamp === "string" ? Date.parse(stamp) : NaN;
      if (!(at >= startedAt - START_SLACK_MS) || at > now + CLOCK_SLACK_MS) return false;
      dated++;
    }
  }
  return dated > 0;
}

/** The daemon gave `sessionId` to the agent it started for the conversation, so the id is the conversation's. Written down only when no
 *  transcript of that id began before the start: none yet (`file` names where it would be), or one whose head began after it. An id that was
 *  already in use, and anything unclear, is not proof. */
export function recordAssignedLink(sessionId: string | undefined, conversationId: string, file: string | undefined, startedAt: number | undefined, now = Date.now()): void {
  if (!sessionId || !file) return;
  let exists = true;
  try { fs.statSync(file); } catch (err) { if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return; exists = false; }
  if (exists && !transcriptBeganAfter(file, startedAt, "claude", now)) return;
  recordProvenLink(sessionId, conversationId, now);
}

/** The id was linked to another conversation than the one written down for it: the entry goes. Called when conversations.json is saved. */
export function dropMovedLinks(cache: Record<string, unknown>, now = Date.now()): void {
  try {
    const m = load();
    if (m.unreadable) return;
    let moved = false;
    for (const [id, entry] of Object.entries(m.map)) {
      if (now - entry.at < FRESH_MS || cache[id] === entry.conversation) continue;
      delete m.map[id];
      moved = true;
    }
    if (moved) schedule(m);
  } catch { /* the entry stays until the cleanup reads it */ }
}

/** For tests: forget what is held in memory, as a restart does. */
export function resetProvenLinks(): void {
  if (memo?.timer) clearTimeout(memo.timer);
  memo = null;
  warned = false;
}
