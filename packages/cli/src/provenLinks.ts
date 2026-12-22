import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "./config/configDir.js";

// The links of a session id to a conversation that this machine KNOWS, as opposed to the ones conversations.json merely holds. The cleanup of a
// deleted temporary session (temporaryCleanup.ts) deletes a transcript only for an id written down here for the conversation the server purged:
// no entry, an entry for another conversation and a file that cannot be read all leave the transcript where it is.
//
// An entry is written where the daemon is certain: it assigned the id to the conversation, or the agent runs in the pane the daemon opened for
// that conversation (matchStartedStub). Nothing is seeded from conversations.json, and a start that was only guessed (a folder match, a lone new
// transcript, a conversation the server already held for the id) never gets one.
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
export function provenLinkState(sessionId: string, conversationId: string): "proven" | "none" | "unreadable" {
  try {
    const m = load();
    if (m.unreadable) return "unreadable";
    return m.map[sessionId]?.conversation === conversationId ? "proven" : "none";
  } catch { return "unreadable"; }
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
