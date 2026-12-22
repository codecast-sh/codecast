// The daemon's memory of temporary sessions the server has expired or deleted.
//
// The server lists, per person, the sessions it expired (every id each ever held, so
// the daemon stops syncing them) and the ones it hard-deleted (the only list whose
// local files may go). This module keeps that list on disk, under the codecast dir,
// so it survives a daemon restart and covers a re-scan of the agent's files before
// the first refresh of a new boot has run. The transcript gate in the daemon asks
// `isTombstoned` for every pass and skips a session found here, whichever agent wrote it.
//
// An expired entry that the server stops listing is dropped after a hold: the person
// pressed Keep (the session syncs again), or its delete has begun (it is in neither
// list for a while, and the server refuses its re-sync all the same).

import * as fs from "node:fs";
import { atomicWriteFile } from "./atomicWrite.js";
import { codecastPath } from "./codecastDir.js";

export interface ExpiredEntry {
  delete_at?: number;
  /** When the server first stopped listing it; absent while listed. */
  absent_since?: number;
}

export interface DeletedEntry {
  deleted_at?: number;
  /** Set once local files were dealt with (deleted, left on purpose or none found), so a later pass leaves them be. */
  handled_at?: number;
}

export interface TombstoneState {
  version: 1;
  expired: Record<string, ExpiredEntry>;
  deleted: Record<string, DeletedEntry>;
}

/** What the server's list said, read in full. */
export interface ServerTombstones {
  expired: { session_id: string; delete_at?: number }[];
  deleted: { session_id: string; deleted_at?: number }[];
}

/** How long an expired entry the server no longer lists is still honoured. */
export const ABSENT_HOLD_MS = 6 * 60 * 60 * 1000;

const FILE = "temporary-tombstones.json";

let cached: { file: string; state: TombstoneState } | null = null;

const emptyState = (): TombstoneState => ({ version: 1, expired: {}, deleted: {} });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function parse(raw: string): TombstoneState {
  const state = emptyState();
  let json: unknown;
  try { json = JSON.parse(raw); } catch { return state; }
  if (!isRecord(json)) return state;
  for (const [id, entry] of Object.entries(isRecord(json.expired) ? json.expired : {})) state.expired[id] = isRecord(entry) ? (entry as ExpiredEntry) : {};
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

/** Whether the session is expired or deleted: its transcript is not synced up, a re-scan included. */
export function isTombstoned(sessionId: string): boolean {
  const state = loadTombstones();
  return Object.hasOwn(state.expired, sessionId) || Object.hasOwn(state.deleted, sessionId);
}

/** Whether the server called the session deleted, the only state in which its local files may go. */
export function isDeletedTombstone(sessionId: string): boolean {
  return Object.hasOwn(loadTombstones().deleted, sessionId);
}

/** Fold a full read of the server's list into the saved state and save it. Returns the state. */
export function applyServerTombstones(list: ServerTombstones, now = Date.now()): TombstoneState {
  const state = loadTombstones();
  const listed = new Set(list.expired.map((row) => row.session_id));
  for (const row of list.expired) state.expired[row.session_id] = { ...(row.delete_at !== undefined ? { delete_at: row.delete_at } : {}) };
  for (const row of list.deleted) {
    state.deleted[row.session_id] = { ...state.deleted[row.session_id], ...(row.deleted_at !== undefined ? { deleted_at: row.deleted_at } : {}) };
    // Deleted now: the expired entry has served.
    delete state.expired[row.session_id];
  }
  for (const [id, entry] of Object.entries(state.expired)) {
    if (listed.has(id)) continue;
    entry.absent_since ??= now;
    if (now - entry.absent_since >= ABSENT_HOLD_MS) delete state.expired[id];
  }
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

/** The deleted ids whose local files have not been dealt with yet. */
export function unhandledDeleted(): string[] {
  return Object.entries(loadTombstones().deleted).filter(([, entry]) => entry.handled_at === undefined).map(([id]) => id);
}

/** For tests: forget the in-memory copy, as a daemon restart does. */
export function forgetTombstoneCache(): void {
  cached = null;
}
