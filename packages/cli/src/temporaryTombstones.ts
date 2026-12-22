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

export interface DeletedEntry {
  deleted_at?: number;
  /** The agent that wrote the session (the server's agent_type), when the server knew it. */
  agent_type?: string;
  /** When the session expired. A file written after it holds work the server never took. */
  expired_at?: number;
  /** Set once local files were dealt with (deleted, left on purpose or none found), so a later pass leaves them be. */
  handled_at?: number;
  /** When an agent last held the session's files: later tries go behind the ones not yet tried. */
  busy_at?: number;
}

export interface TombstoneState {
  version: 1;
  deleted: Record<string, DeletedEntry>;
}

/** What the server's list said, read in full. */
export interface ServerTombstones {
  deleted: { session_id: string; deleted_at?: number; agent_type?: string; expired_at?: number }[];
}

const FILE = "temporary-tombstones.json";

let cached: { file: string; state: TombstoneState } | null = null;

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
  try { state = parse(fs.readFileSync(file, "utf8")); } catch { /* none yet */ }
  cached = { file, state };
  return state;
}

export function saveTombstones(state: TombstoneState): void {
  const file = codecastPath(FILE);
  cached = { file, state };
  atomicWriteFile(file, JSON.stringify(state, null, 2), { mode: 0o600 });
}

/** Whether the server called the session deleted, the only state in which its local files may go. */
export function isDeletedTombstone(sessionId: string): boolean {
  return Object.hasOwn(loadTombstones().deleted, sessionId);
}

/** Fold a full read of the server's list into the saved state and save it. A handled entry the server no longer lists
 *  is dropped, so the file does not grow without end. Returns the state. */
export function applyServerTombstones(list: ServerTombstones): TombstoneState {
  const state = loadTombstones();
  const listed = new Set<string>();
  for (const row of list.deleted) {
    listed.add(row.session_id);
    state.deleted[row.session_id] = {
      ...state.deleted[row.session_id],
      ...(row.deleted_at !== undefined ? { deleted_at: row.deleted_at } : {}),
      ...(row.agent_type ? { agent_type: row.agent_type } : {}),
      ...(row.expired_at !== undefined ? { expired_at: row.expired_at } : {}),
    };
  }
  for (const [id, entry] of Object.entries(state.deleted)) if (entry.handled_at !== undefined && !listed.has(id)) delete state.deleted[id];
  saveTombstones(state);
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

/** The deleted ids whose local files have not been dealt with yet, those an agent held least recently first: a few busy ids never starve the rest. */
export function unhandledDeleted(): string[] {
  return Object.entries(loadTombstones().deleted)
    .filter(([, entry]) => entry.handled_at === undefined)
    .sort(([, a], [, b]) => (a.busy_at ?? 0) - (b.busy_at ?? 0))
    .map(([id]) => id);
}

/** Record that an agent held the session's files this time, so the next run tries the others first. */
export function markBusy(sessionId: string, now = Date.now()): void {
  const state = loadTombstones();
  const entry = state.deleted[sessionId];
  if (!entry) return;
  entry.busy_at = now;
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
