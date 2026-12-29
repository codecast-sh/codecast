// The daemon's memory of temporary sessions the server has hard-deleted.
//
// The server lists, per person, the sessions it hard-deleted (every id each ever held):
// the only sessions whose local files may go, and the only ones the daemon stops syncing.
// This module keeps that list on disk, under the codecast dir, so it survives a daemon
// restart and covers a re-scan of the agent's files before the first refresh of a new
// boot has run. The transcript gate in the daemon asks `isDeletedTombstone` for every
// pass and skips a session found here, whichever agent wrote it.
//
// An EXPIRED session is not gated. The server hides it and revives it on a write newer
// than its expiry, or stores an older write hidden (reviveForWrite), and refuses a
// session whose delete has begun: a re-scan of an expired session's transcript must
// reach it, or work done after the expiry stays on this machine and is unlinked at the
// hard delete. The daemon never reads the server's expired list.

import * as fs from "node:fs";
import { atomicWriteFile } from "./atomicWrite.js";
import { codecastPath } from "./codecastDir.js";
import { getSyncRecord, updateSyncRecord } from "./syncLedger.js";
import { getPosition } from "./positionTracker.js";

export interface DeletedEntry {
  deleted_at?: number;
  /** The conversation the server purged under this id. The files go only when this machine's own record (conversations.json) links the id to this same conversation. */
  conversation_id?: string;
  /** The agent that wrote the session (the server's agent_type), when the server knew it. */
  agent_type?: string;
  /** When the session expired. A file written after it holds work the server never took. */
  expired_at?: number;
  /** The newest message the server held when it purged the session (the machine's clock). Absent on a tombstone from before the server recorded it. */
  last_message_at?: number;
  /** The id of that message in the transcript it came from. */
  last_message_uuid?: string;
  /** Set once local files were dealt with (deleted, left on purpose or none found), so a later pass leaves them be. */
  handled_at?: number;
  /** When an agent last held the session's files: later tries go behind the ones not yet tried. */
  busy_at?: number;
  /** How many times in a row the session was busy (an agent held it, a store or folder could not be read, a command failed): a session that stays
   *  busy is retried more slowly, so one broken session does not cost a try on every run for ever. */
  busy_tries?: number;
  /** The sync ledger entries the transcript gate raised for this session's files (file -> what it wrote and what the entry held before), so they go back when the server stops listing the id. */
  gated?: Record<string, { at: number; was: number }>;
  /** How many runs found no file at all for the session. A file may appear late (a machine that syncs later, a profile that is added), so it is looked for again a few times, slowly, before the session is handled for good. */
  not_found_tries?: number;
}

export interface TombstoneState {
  version: 1;
  deleted: Record<string, DeletedEntry>;
}

/** What the server's list said, read in full. */
export interface ServerTombstones {
  deleted: { session_id: string; conversation_id?: string; deleted_at?: number; agent_type?: string; expired_at?: number; last_message_at?: number; last_message_uuid?: string }[];
}

const FILE = "temporary-tombstones.json";
/** A session an agent held is not looked at again for this long. */
export const BUSY_RETRY_MS = 30 * 60 * 1000;
/** After this many busy tries in a row the retry is slower: a session busy for this long is held by something long lived or broken. It is still tried, never given up. */
export const BUSY_SLOW_AFTER = 6;
export const BUSY_SLOW_RETRY_MS = 6 * 60 * 60 * 1000;

/** How many runs that find no file at all it takes to call the session handled. Each waits BUSY_SLOW_RETRY_MS after the one before. */
export const NOT_FOUND_TRIES = 3;

const retryAfter = (entry: DeletedEntry) => ((entry.busy_tries ?? 0) >= BUSY_SLOW_AFTER || (entry.not_found_tries ?? 0) > 0 ? BUSY_SLOW_RETRY_MS : BUSY_RETRY_MS);

/** `saved` is the text on disk as last read or written (null: no file), so a save can tell whether anything changed. */
let cached: { file: string; state: TombstoneState; saved: string | null } | null = null;

const emptyState = (): TombstoneState => ({ version: 1, deleted: {} });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parse(raw: string): TombstoneState {
  const state = emptyState();
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return state; }
  if (!isRecord(json)) return state;
  for (const [id, entry] of Object.entries(isRecord(json.deleted) ? json.deleted : {})) state.deleted[id] = isRecord(entry) ? (entry as DeletedEntry) : {};
  return state;
}

/** The tombstones as last saved, read from disk once per codecast dir and then held in memory. */
export function loadTombstones(): TombstoneState {
  const file = codecastPath(FILE);
  if (cached?.file === file) return cached.state;
  let state = emptyState();
  let saved: string | null = null;
  try { saved = fs.readFileSync(file, "utf8"); state = parse(saved); } catch { /* none yet */ }
  cached = { file, state, saved };
  return state;
}

const serialize = (state: TombstoneState) => JSON.stringify(state, null, 2);

export function saveTombstones(state: TombstoneState): void {
  const file = codecastPath(FILE);
  const text = serialize(state);
  cached = { file, state, saved: text };
  atomicWriteFile(file, text, { mode: 0o600 });
}

/** Whether the server called the session deleted, the only state in which its local files may go. */
export function isDeletedTombstone(sessionId: string): boolean {
  return Object.hasOwn(loadTombstones().deleted, sessionId);
}

/** The transcript gate: whether the pass for this session is skipped because the server deleted it. A file the person keeps using (it was left on
 *  disk, or the agent still writes it) would otherwise show as unsynced to the watchdog and `cast status` on every pass, since nothing reads it any
 *  more. The sync ledger, which those two read, is brought up to the file's size and time, as the server's own refusal of a session did. The read
 *  position (positions.json) is not moved: a session the server stops listing (an ordinary one took the id) reads the file from where it was. */
export function gateDeletedTranscript(sessionId: string, file: string): boolean {
  if (!isDeletedTombstone(sessionId)) return false;
  // Only a per-session transcript has a size that means "unread bytes". A shared store (OpenCode's opencode.db, Cursor's state.vscdb) holds other
  // sessions too, and its ledger entry counts rows, not bytes: writing its size there would turn a watermark of 7 into 500000.
  if (!file.endsWith(".jsonl")) return true;
  try {
    const stat = fs.statSync(file);
    const record = getSyncRecord(file);
    if (!record || record.lastSyncedPosition < stat.size || record.lastSyncedAt < stat.mtimeMs) {
      const at = Date.now();
      const state = loadTombstones();
      const entry = state.deleted[sessionId];
      if (entry) {
        entry.gated = { ...entry.gated, [file]: { at, was: entry.gated?.[file]?.was ?? record?.lastSyncedAt ?? 0 } };
        saveTombstones(state);
      }
      updateSyncRecord(file, { lastSyncedAt: at, lastSyncedPosition: Math.max(record?.lastSyncedPosition ?? 0, stat.size) });
    }
  } catch { /* a file that cannot be looked at is not counted either way */ }
  return true;
}

/** The server stopped listing the id: its file is read again, so the bytes the gate counted as synced are unsynced again. The ledger goes back to the read
 *  position, unless something wrote it since the gate did (a real sync). */
function ungate(entry: DeletedEntry): void {
  for (const [file, gate] of Object.entries(entry.gated ?? {})) {
    try {
      if (getSyncRecord(file)?.lastSyncedAt !== gate.at) continue;
      updateSyncRecord(file, { lastSyncedAt: gate.was, lastSyncedPosition: getPosition(file) });
    } catch { /* the watchdog finds the file on its own scan */ }
  }
}

/** What was decided about a session's files: whether they were dealt with, and the tries that led to it. */
function withoutDecision(entry: DeletedEntry): DeletedEntry {
  const { handled_at: _h, busy_at: _b, busy_tries: _t, not_found_tries: _n, ...rest } = entry;
  return rest;
}

/** Fold a full read of the server's list into the saved state and save it when it changed. An entry the server no longer lists, handled
 *  or not, is dropped: the list shrinks when an ordinary session takes an id (or the server's own check leaves it out), and the daemon
 *  must then neither erase files named by it nor keep its session from syncing. It also keeps the file from growing without end. Call it
 *  only with a read that finished: a failed or unauthenticated read must never reach it, since every id the list lacks is forgotten.
 *  Returns the state. */
export function applyServerTombstones(list: ServerTombstones): TombstoneState {
  const state = loadTombstones();
  const listed = new Set<string>();
  for (const row of list.deleted) {
    listed.add(row.session_id);
    const before = state.deleted[row.session_id];
    // The id was purged again (a second temporary session used it): the later times say what to bound the files by, so what was
    // decided about the first session's files is decided again.
    const again = before && ((row.deleted_at !== undefined && before.deleted_at !== undefined && row.deleted_at > before.deleted_at)
      || (row.conversation_id !== undefined && before.conversation_id !== undefined && row.conversation_id !== before.conversation_id));
    state.deleted[row.session_id] = {
      ...(again ? withoutDecision(before) : before),
      ...(row.deleted_at !== undefined ? { deleted_at: row.deleted_at } : {}),
      ...(row.conversation_id ? { conversation_id: row.conversation_id } : {}),
      ...(row.agent_type ? { agent_type: row.agent_type } : {}),
      ...(row.expired_at !== undefined ? { expired_at: row.expired_at } : {}),
      ...(row.last_message_at !== undefined ? { last_message_at: row.last_message_at } : {}),
      ...(row.last_message_uuid !== undefined ? { last_message_uuid: row.last_message_uuid } : {}),
    };
  }
  for (const [id, entry] of Object.entries(state.deleted)) if (!listed.has(id)) { ungate(entry); delete state.deleted[id]; }
  if (cached?.saved !== serialize(state)) saveTombstones(state);
  return state;
}

/** Record that a deleted session's local files were dealt with. */
export function markHandled(sessionId: string, now = Date.now()): void {
  const state = loadTombstones();
  const entry = state.deleted[sessionId];
  if (!entry) return;
  entry.handled_at = now;
  saveTombstones(state);
}

/** No file at all was found for the session this time. It is looked for again a few times at the slow rate before it counts as handled. */
export function markNotFound(sessionId: string, now = Date.now()): void {
  const state = loadTombstones();
  const entry = state.deleted[sessionId];
  if (!entry) return;
  entry.not_found_tries = (entry.not_found_tries ?? 0) + 1;
  if (entry.not_found_tries >= NOT_FOUND_TRIES) entry.handled_at = now;
  else entry.busy_at = now;
  saveTombstones(state);
}

/** The deleted ids whose local files have not been dealt with yet and are due, those an agent held least recently first: a few busy
 *  ids never starve the rest. An id an agent held within its retry time of `now` is not due (BUSY_RETRY_MS, and BUSY_SLOW_RETRY_MS once it was busy BUSY_SLOW_AFTER times in a row). */
export function unhandledDeleted(now = Date.now()): string[] {
  return Object.entries(loadTombstones().deleted)
    .filter(([, entry]) => entry.handled_at === undefined && (entry.busy_at === undefined || now - entry.busy_at >= retryAfter(entry)))
    .sort(([, a], [, b]) => (a.busy_at ?? 0) - (b.busy_at ?? 0))
    .map(([id]) => id);
}

/** Record that an agent held the session's files this time, so the next run tries the others first. */
export function markBusy(sessionId: string, now = Date.now()): void {
  const state = loadTombstones();
  const entry = state.deleted[sessionId];
  if (!entry) return;
  entry.busy_at = now;
  entry.busy_tries = (entry.busy_tries ?? 0) + 1;
  saveTombstones(state);
}

/** What the server said of a deleted session: the agent that wrote it and when it expired. */
export function deletedEntry(sessionId: string): DeletedEntry | undefined {
  return loadTombstones().deleted[sessionId];
}

/** For tests: forget the in-memory copy, as a daemon restart does. */
export function forgetTombstoneCache(): void {
  cached = null;
}
