import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "./config/configDir.js";

// The daemon's local sessionId -> conversationId map. It answers "which
// conversation is this session" without the server, which matters in a
// session's first seconds: the server-side session_id binding rides the
// daemon's retry queue, so a just-started or just-resumed session misses on
// the server while this file already has the answer.
export function readLocalConversationMap(): Record<string, string> {
  try {
    const cacheFile = path.join(defaultConfigDir(), "conversations.json");
    if (!fs.existsSync(cacheFile)) return {};
    return JSON.parse(fs.readFileSync(cacheFile, "utf-8")) as Record<string, string>;
  } catch {
    return {};
  }
}

let strictMemo: { file: string; text: string; map: Record<string, unknown> } | null = null;

/** The conversation this machine's own record links a session id to, read the strict way for a caller that acts on the answer (the cleanup of a
 *  deleted temporary session). `readLocalConversationMap` answers an empty map for a file it cannot read, which would read as "no entry". Here a
 *  missing file is no entry, and a file that cannot be read or parsed, or is not a map, is "unreadable". The file is read on every call, since a
 *  stale answer is a wrong one: only the parse is held, and only while the text is exactly the same (the file is large on a busy machine). */
export function localConversationEntry(sessionId: string): { conversation: string | null } | "unreadable" {
  const file = path.join(defaultConfigDir(), "conversations.json");
  try {
    let text: string;
    try { text = fs.readFileSync(file, "utf-8"); } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return code === "ENOENT" || code === "ENOTDIR" ? { conversation: null } : "unreadable";
    }
    if (!strictMemo || strictMemo.file !== file || strictMemo.text !== text) {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "unreadable";
      strictMemo = { file, text, map: parsed as Record<string, unknown> };
    }
    const value = Object.hasOwn(strictMemo.map, sessionId) ? strictMemo.map[sessionId] : undefined;
    return { conversation: typeof value === "string" && value ? value : null };
  } catch {
    return "unreadable";
  }
}

// ── Links this machine only guessed ─────────────────────────────────────────
// conversations.json says which conversation a session id belongs to, and the cleanup of a deleted temporary session takes that as proof the
// session's files were that conversation's own. Most links are proven: the daemon assigned the id, matched the pane, started or resumed that
// exact id, or minted the conversation from the transcript itself. A few are guesses (a started session matched to a transcript by its folder
// alone, a lone new transcript in a folder, an entry restored from the server for a live session). A guess is recorded here, in a file beside
// conversations.json, before the link is made, and the cleanup leaves the files of a guessed id. The file holds the conversation each id was
// last guessed to belong to.
const GUESSED_FILE = "guessed-links.json";

/** Whether the link of a session id to a conversation was a guess. A file that is there and cannot be read or parsed is "unreadable", never "none". */
export function guessedLinkState(sessionId: string, conversationId: string, configDir = defaultConfigDir()): "guessed" | "none" | "unreadable" {
  let text: string;
  try { text = fs.readFileSync(path.join(configDir, GUESSED_FILE), "utf-8"); } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "none" : "unreadable";
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "unreadable";
    if (!Object.hasOwn(parsed, sessionId)) return "none";
    const value = (parsed as Record<string, unknown>)[sessionId];
    // Anything but another conversation's name is read as a guess: the safe side.
    return typeof value === "string" && value !== conversationId ? "none" : "guessed";
  } catch {
    return "unreadable";
  }
}

/** Record that a session id is about to be linked to a conversation on a guess. Call it before the link is written, and make the link only when it
 *  returns: it throws when the mark cannot be written, and a file already there that cannot be read is never overwritten (the marks in it
 *  would be lost). Atomic, so a reader never sees half a file. */
export function markGuessedLink(sessionId: string, conversationId: string, configDir = defaultConfigDir()): void {
  const file = path.join(configDir, GUESSED_FILE);
  let marks: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${GUESSED_FILE} is not a map`);
    marks = parsed as Record<string, unknown>;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") throw err;
  }
  if (marks[sessionId] === conversationId) return;
  marks[sessionId] = conversationId;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(marks), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** What the server said about one session the last time something asked
 *  (/cli/session-links): its conversation, and whether its team can read it. */
export interface CachedSessionLink {
  conversation_id: string;
  team_visible: boolean;
  checked_at: number;
}

// Kept beside conversations.json, by the session trailer hook, so a session's
// second commit costs no request. Entries a week old are dropped on write.
const SESSION_LINKS_FILE = "session-links.json";
const SESSION_LINK_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export function readSessionLinkCache(configDir = defaultConfigDir()): Record<string, CachedSessionLink> {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(configDir, SESSION_LINKS_FILE), "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Records one session's link. Atomic (temp file + rename), so a hook running
 *  in another session never reads half a file; a failed write costs nothing. */
export function writeSessionLinkCache(sessionId: string, link: CachedSessionLink, configDir = defaultConfigDir()): void {
  try {
    const all = readSessionLinkCache(configDir);
    all[sessionId] = link;
    for (const [id, l] of Object.entries(all)) {
      if (!(l?.checked_at > link.checked_at - SESSION_LINK_KEEP_MS)) delete all[id];
    }
    const file = path.join(configDir, SESSION_LINKS_FILE);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    // The next commit asks the server again.
  }
}
