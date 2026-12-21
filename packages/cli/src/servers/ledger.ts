// Which server each session syncs to, recorded the first time it is named and
// never changed after that.
//
// A rule decides where a NEW session goes. The ledger decides where an
// existing one goes, so moving a folder's rule afterward leaves its history
// where it is and never copies it. Entries are lines appended to
// session-servers.jsonl, `{"session":"...","conversation":"...","server":"..."}`,
// and the first line that names a session (or a conversation) wins: a later
// line for the same one is ignored on read, so no writer, and no hand edit,
// can move a session by appending. An append is one short write, so a crash
// leaves a whole line or none.
//
// Ids the server hands out for other work (a pending message, a permission, a
// command) are remembered in memory only, bounded: they are re-delivered with
// their feed after a restart, and only the daemon's handlers ever ask.

import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir.js";
import { DEFAULT_SERVER } from "./rules.js";

export const LEDGER_FILE = "session-servers.jsonl";
const FEED_ID_CAP = 20_000;

/** A run of letters and digits long enough to be (the start of) an id: Convex ids and UUIDs break at the first hyphen to 8+ characters. */
const ID_RUN = /[0-9A-Za-z]{8,}/g;
/** The shortest start of an id that counts as naming it: what log lines print (`id.slice(0, 8)` and up). */
const ID_PREFIX = 8;

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export class ServerLedger {
  private readonly sessions = new Map<string, string>();
  private readonly conversations = new Map<string, string>();
  private readonly feed = new Map<string, string>();
  // The folder a session was placed in, recorded with the pin of the start that made it (a conversation's too).
  private readonly folders = new Map<string, string>();
  // Bumped by every change, so the prefix index below is rebuilt only when an id was added.
  private version = 0;
  private index: { version: number; server: string; byPrefix: Map<string, string[]> } | null = null;

  constructor(private readonly file: string = path.join(defaultConfigDir(), LEDGER_FILE)) {
    this.load();
  }

  /**
   * Why the file could not be read, or undefined. A missing file is an empty ledger. One that exists and cannot
   * be read, or has a line in the middle that is not an entry, leaves the pins unknown: every session no
   * line names would read as the default's, so the router holds them all, as for an unreadable servers.json.
   */
  unreadable: string | undefined;

  private load(): void {
    let text = "";
    try {
      text = fs.readFileSync(this.file, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") this.unreadable = `${this.file} cannot be read: ${(err as Error).message}`;
      return;
    }
    const lines = text.split("\n");
    let last = lines.length - 1;
    while (last >= 0 && !lines[last].trim()) last--;
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      try {
        const row = JSON.parse(line) as { session?: string; conversation?: string; server?: string; folder?: string };
        if (typeof row.server !== "string") return;
        if (typeof row.session === "string" && !this.sessions.has(row.session)) { this.sessions.set(row.session, row.server); this.keep(row.session, row.folder); }
        if (typeof row.conversation === "string" && !this.conversations.has(row.conversation)) { this.conversations.set(row.conversation, row.server); this.keep(row.conversation, row.folder); }
      } catch {
        // A torn last line is a write cut short: the entry it would have made is made again by the next call. Any other line that does not parse has lost a pin.
        if (i !== last) this.unreadable ??= `${this.file} has a line that is not an entry (line ${i + 1}), so which server holds each session is unknown`;
      }
    });
  }

  private keep(id: string, folder: unknown): void {
    if (typeof folder === "string" && folder) this.folders.set(id, folder);
  }

  /** The folder the session or conversation was placed in when its pin was made, as the start named it; undefined for a pin made without one. */
  folderOf(id: string): string | undefined {
    return this.folders.get(id);
  }

  serverOfSession(sessionId: string): string | undefined {
    return this.sessions.get(sessionId);
  }

  serverOfConversation(conversationId: string): string | undefined {
    return this.conversations.get(conversationId);
  }

  /**
   * The server a conversation or session is pinned to, exactly as given: only what a pin says, never a lookup
   * inside free text and never a feed record, which only says who handed an id out and must not decide where a
   * conversation's own calls go.
   */
  serverOf(value: string): string | undefined {
    return this.conversations.get(value) ?? this.sessions.get(value);
  }

  /** The server that handed out an id of its own (a pending message, a permission, a command, a stored file) since this process started. */
  serverOfFeed(value: string): string | undefined {
    return this.feed.get(value);
  }

  /** The server of the session whose id a file path holds (a transcript is named by its session). For a value known to be a path, never for text. */
  serverOfPath(value: string): string | undefined {
    if (value.length < 36) return undefined;
    for (const m of value.matchAll(UUID)) {
      const hit = this.sessions.get(m[0].toLowerCase()) ?? this.sessions.get(m[0]);
      if (hit) return hit;
    }
    return undefined;
  }

  /**
   * Whether `text` names an id pinned to a server other than `server`, whole or
   * by its start. Log lines print ids shortened (`id.slice(0, 8)`, `slice(0, 12)`)
   * and Convex ids are not UUIDs, so this looks at every run of 8+ letters and
   * digits and asks whether it begins an id (or an id begins it). The index of
   * other servers' ids is kept until an id is added, so a batch of lines costs
   * one pass over each.
   */
  namesIdOutside(text: string, server: string): boolean {
    if (!this.index || this.index.version !== this.version || this.index.server !== server) {
      const byPrefix = new Map<string, string[]>();
      for (const group of [this.sessions, this.conversations, this.feed]) {
        for (const [id, owner] of group) {
          if (owner === server || id.length < ID_PREFIX) continue;
          const key = id.slice(0, ID_PREFIX).toLowerCase();
          byPrefix.set(key, [...(byPrefix.get(key) ?? []), id.toLowerCase()]);
        }
      }
      this.index = { version: this.version, server, byPrefix };
    }
    if (this.index.byPrefix.size === 0) return false;
    for (const m of text.matchAll(ID_RUN)) {
      const run = m[0].toLowerCase();
      if (this.index.byPrefix.get(run.slice(0, ID_PREFIX))?.some((id) => id.startsWith(run) || run.startsWith(id))) return true;
    }
    return false;
  }

  /** Whether any session or conversation is pinned to a server other than the default: the router is needed even with no server stored. */
  hasExtraPins(): boolean {
    for (const s of this.sessions.values()) if (s !== DEFAULT_SERVER) return true;
    for (const s of this.conversations.values()) if (s !== DEFAULT_SERVER) return true;
    return false;
  }

  /**
   * Pin a session (and its conversation, when known) to `server`. A session
   * already pinned keeps its server, and the one it is pinned to is returned.
   * A conversation first seen here is bound to the session's server, never to
   * the one asked for. `folder` is where a start placed it, kept with the pin of
   * an id first seen here: it is the one folder a later resume may name whatever
   * the rules say by then.
   */
  pin(sessionId: string | undefined, conversationId: string | undefined, server: string, folder?: string): string {
    const settled = (sessionId ? this.sessions.get(sessionId) : undefined) ?? (conversationId ? this.conversations.get(conversationId) : undefined) ?? server;
    const rows: Array<{ session?: string; conversation?: string; server: string; folder?: string }> = [];
    if (sessionId && !this.sessions.has(sessionId)) {
      this.sessions.set(sessionId, settled);
      this.keep(sessionId, folder);
      rows.push({ session: sessionId, server: settled, ...(folder ? { folder } : {}) });
    }
    if (conversationId && !this.conversations.has(conversationId)) {
      this.conversations.set(conversationId, settled);
      this.keep(conversationId, folder);
      rows.push({ conversation: conversationId, server: settled, ...(folder ? { folder } : {}) });
    }
    if (rows.length > 0) { this.version++; this.append(rows); }
    return settled;
  }

  /**
   * Pin many sessions at once (their conversations are the values), in one
   * append. Already-pinned ones keep their server, and a session whose
   * conversation is pinned elsewhere follows the conversation, the way `pin`
   * settles: a fork or an agent switch writes the new session's cache entry
   * before it pins it, and a restart in between must not hand it to `server`.
   */
  pinAll(pairs: ReadonlyArray<readonly [string, string]>, server: string): void {
    const rows: object[] = [];
    for (const [sessionId, conversationId] of pairs) {
      const settled = this.sessions.get(sessionId) ?? (conversationId ? this.conversations.get(conversationId) : undefined) ?? server;
      if (!this.sessions.has(sessionId)) { this.sessions.set(sessionId, settled); rows.push({ session: sessionId, server: settled }); }
      if (conversationId && !this.conversations.has(conversationId)) { this.conversations.set(conversationId, settled); rows.push({ conversation: conversationId, server: settled }); }
    }
    if (rows.length > 0) { this.version++; this.append(rows); }
  }

  /**
   * Pin every session of `cache` (session id to conversation id) that no line names yet: to its conversation's
   * server when that is pinned, else to `server`. Nothing already pinned moves. One append, and none when nothing is new.
   */
  pinMissing(cache: Readonly<Record<string, string>>, server: string): void {
    const rows: object[] = [];
    for (const sessionId in cache) {
      const conversationId = cache[sessionId];
      if (this.sessions.has(sessionId) && (!conversationId || this.conversations.has(conversationId))) continue;
      const settled = this.sessions.get(sessionId) ?? (conversationId ? this.conversations.get(conversationId) : undefined) ?? server;
      if (!this.sessions.has(sessionId)) { this.sessions.set(sessionId, settled); rows.push({ session: sessionId, server: settled }); }
      if (conversationId && !this.conversations.has(conversationId)) { this.conversations.set(conversationId, settled); rows.push({ conversation: conversationId, server: settled }); }
    }
    if (rows.length > 0) { this.version++; this.append(rows); }
  }

  /** Remember a feed id (a pending message, a permission) for as long as this process runs. */
  remember(id: string, server: string): void {
    if (this.feed.has(id)) return;
    if (this.feed.size >= FEED_ID_CAP) this.feed.delete(this.feed.keys().next().value as string);
    this.feed.set(id, server);
    this.version++;
  }

  /** How many sessions and conversations are pinned to `server`. */
  countOn(server: string): number {
    let n = 0;
    for (const s of this.sessions.values()) if (s === server) n++;
    for (const s of this.conversations.values()) if (s === server) n++;
    return n;
  }

  /** Session ids pinned to `server`. */
  sessionsOn(server: string): string[] {
    return [...this.sessions].filter(([, s]) => s === server).map(([id]) => id);
  }

  private append(rows: object[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", { mode: 0o600 });
  }
}

/**
 * The server the session a process runs in is pinned to, from the variables the
 * hooks export (CODECAST_CONVERSATION_ID, CODECAST_SESSION_ID,
 * CODECAST_MANAGED_SESSION), or undefined outside a session or when it is not
 * pinned. The ledger is only opened when one of them is set.
 */
export function serverOfEnvironment(env: Record<string, string | undefined>, file: string): string | undefined {
  const conversation = env.CODECAST_CONVERSATION_ID || undefined;
  const session = env.CODECAST_SESSION_ID || env.CODECAST_MANAGED_SESSION || undefined;
  if ((!conversation && !session) || !fs.existsSync(file)) return undefined;
  const ledger = new ServerLedger(file);
  return (conversation ? ledger.serverOfConversation(conversation) : undefined) ?? (session ? ledger.serverOfSession(session) : undefined);
}
