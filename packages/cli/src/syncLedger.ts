import * as fs from "fs";
import * as path from "path";
import { rebindingStore } from "./cachedJsonStore.js";
import { walkFiles } from "./fsWalk.js";
import { defaultConfigDir } from "./config/configDir.js";

// Load legacy positions.json for backward compatibility — a one-time fallback for
// ledger entries that predate the ledger. The file is never written anymore, so read
// it once and cache: findUnsyncedFiles runs on every sweep and getSyncRecord on every
// synced file, and re-parsing a legacy blob from disk each call is pure event-loop tax.
let cachedPositions: { filePath: string; positions: Record<string, number> } | null = null;
function loadPositions(): Record<string, number> {
  const filePath = path.join(defaultConfigDir(), "positions.json");
  if (cachedPositions?.filePath === filePath) return cachedPositions.positions;
  let positions: Record<string, number> = {};
  try {
    if (fs.existsSync(filePath)) positions = JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {}
  cachedPositions = { filePath, positions };
  return positions;
}

export interface SyncRecord {
  lastSyncedAt: number;
  lastSyncedPosition: number;
  messageCount: number;
  conversationId?: string;
  isLegacyFallback?: boolean;
  sourceGeneration?: {
    client: string;
    sessionId: string;
    dev: number;
    ino: number;
    birthtimeMs: number;
    unit: "bytes" | "count" | "signatures";
    watermark: number | string;
    /** Signature clients only: `watermark` one entry short, so a restart can
     *  still prove the prefix when the last synced message kept streaming. */
    settledWatermark?: string;
    prefixProven: boolean;
  };
}

interface SyncLedger {
  [filePath: string]: SyncRecord;
}

// Cached, debounced store. Replaces the old full-file read-modify-write on every
// markSynced (which on a 1MB+ ledger blocked the daemon event loop ~15ms per sync
// and grew without bound). Dead transcripts are pruned on load.
const store = rebindingStore<SyncRecord>(() => path.join(defaultConfigDir(), "sync-ledger.json"), {
  keepOnLoadAsync: (filePath) => fs.promises.access(filePath).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code !== "ENOENT" && error.code !== "ENOTDIR",
  ),
});

export function getSyncRecord(filePath: string): SyncRecord | null {
  const record = store().get(filePath);
  if (record) {
    return record;
  }

  // Fallback to legacy positions.json
  const positions = loadPositions();
  if (positions[filePath] !== undefined) {
    return {
      lastSyncedAt: 0,
      lastSyncedPosition: positions[filePath],
      messageCount: 0,
      isLegacyFallback: true,
    };
  }

  return null;
}

export function updateSyncRecord(
  filePath: string,
  update: Partial<SyncRecord>
): void {
  const existing = store().get(filePath) || {
    lastSyncedAt: 0,
    lastSyncedPosition: 0,
    messageCount: 0,
  };
  store().set(filePath, { ...existing, ...update });
}

export function markSynced(
  filePath: string,
  position: number,
  messageCount: number,
  conversationId?: string
): void {
  updateSyncRecord(filePath, {
    lastSyncedAt: Date.now(),
    lastSyncedPosition: position,
    messageCount,
    conversationId,
  });
}

// Signature-sync clients (grok, pi) keep lastSyncedPosition at 0. A pass that
// finds no new messages still examined the file, so stamp lastSyncedAt or the
// next mtime bump (session-end hooks) looks like a wedged backlog.
export function markExamined(filePath: string, at: number = Date.now()): void {
  const existing = store().get(filePath);
  if (!existing) return;
  store().set(filePath, { ...existing, lastSyncedAt: at });
}

export function getAllSyncRecords(options?: { refresh?: boolean }): SyncLedger {
  if (options?.refresh) store().reloadIfChanged();
  return store().getAll();
}

// First top-level `timestamp` found in a chunk of JSONL, as epoch ms. Lines
// without one (agent-name rows, truncated tails) are skipped; content-embedded
// timestamps can't match because only the parsed line's own field is read.
export function oldestTimestampInChunk(chunk: string): number | null {
  for (const line of chunk.split("\n")) {
    if (!line.trim()) continue;
    try {
      const t = Date.parse(JSON.parse(line)?.timestamp);
      if (Number.isFinite(t)) return t;
    } catch {
      /* not a complete JSON line — skip */
    }
  }
  return null;
}

// Age of the oldest unsynced content: read the lines just past the synced
// position and return the first timestamp. Distinguishes "content has been
// waiting for ages" (a wedged sync) from "a quiet file just burst back to life"
// (a resumed session the sync loop simply hasn't drained yet). Null when the
// file can't be read or no timestamped line exists in the window.
export function readOldestUnsyncedTimestamp(
  filePath: string,
  position: number,
  windowBytes: number = 64 * 1024
): number | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(windowBytes);
    const bytes = fs.readSync(fd, buf, 0, buf.length, Math.max(0, position));
    return oldestTimestampInChunk(buf.toString("utf-8", 0, bytes));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// True when the bytes past the synced position hold no newline: an agent killed
// while writing leaves half a line at the end of its transcript. A pass consumes
// whole lines only, so there is nothing to sync until the agent writes again, and
// without this the file counts as stuck and is synced again on every sweep.
export function endsMidLine(filePath: string, position: number, size: number): boolean {
  if (size <= position) return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(Math.min(size - position, 64 * 1024));
    for (let at = position; at < size; ) {
      const bytes = fs.readSync(fd, buf, 0, buf.length, at);
      if (bytes <= 0) return false;
      if (buf.subarray(0, bytes).includes(0x0a)) return false;
      at += bytes;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

// The one decision both walkers share: does this .jsonl file have unsynced content?
// JSONL session files are append-only, so size > lastSyncedPosition is the only real
// signal of unsynced content. We surface those regardless of age — otherwise a sync
// that wedged 8+ days ago never recovers (the age filter, applied unconditionally,
// used to hide them forever). An mtime newer than lastSyncedAt is NOT a reliable
// proxy for new content (touch, compact-in-place, or just clock skew can update
// mtime without appending bytes); using it here surfaces dozens of false-positive
// "pending" files that the sync loop can't drain because size == position is a no-op.
function isUnsynced(
  fullPath: string,
  stats: { size: number; mtimeMs: number },
  now: number,
  maxAgeMs: number,
  ledger: SyncLedger,
  positions: Record<string, number>,
): boolean {
  const record = ledger[fullPath];
  if (record) return stats.size > record.lastSyncedPosition && !endsMidLine(fullPath, record.lastSyncedPosition, stats.size);

  const legacyPosition = positions[fullPath];
  if (legacyPosition !== undefined) return stats.size > legacyPosition;

  return now - stats.mtimeMs <= maxAgeMs;
}

export function findUnsyncedFiles(
  baseDir: string,
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000,
  includeFile?: (filePath: string) => boolean,
): string[] {
  const ledger = store().getAll();
  const positions = loadPositions(); // Fallback to legacy positions.json
  const now = Date.now();
  const unsynced: string[] = [];

  if (!fs.existsSync(baseDir)) return unsynced;

  const scanDir = (dir: string) => {
    try {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          scanDir(fullPath);
        } else if (entry.name.endsWith(".jsonl")) {
          if (includeFile && !includeFile(fullPath)) continue;
          try {
            const stats = fs.statSync(fullPath);
            if (isUnsynced(fullPath, stats, now, maxAgeMs, ledger, positions)) {
              unsynced.push(fullPath);
            }
          } catch {
            // Can't stat file, skip
          }
        }
      }
    } catch {
      // Can't read directory, skip
    }
  };

  scanDir(baseDir);
  return unsynced;
}

// Async twin of findUnsyncedFiles for the daemon's hot paths. The sync walk holds
// the event loop for the whole ~3.5k-file scan of ~/.claude/projects (readdirSync +
// statSync per file); at that scale it reads as a multi-second freeze that starves
// heartbeats and message delivery. This version rides fsWalk's promise-based,
// batched walk, so a sweep interleaves with live work.
export async function findUnsyncedFilesAsync(
  baseDir: string | string[],
  maxAgeMs: number = 7 * 24 * 60 * 60 * 1000,
  includeFile?: (filePath: string, observation?: import("./fsWalk.js").WalkFile) => boolean,
  // Which directories to enter (fsWalk semantics). The daemon passes the
  // watcher's rule so a sweep skips every tool-results/memory/checkpoint dir
  // instead of reading and discarding them (3947 dirs for 7918 files on one
  // machine, most of them out of scope).
  dirFilter?: (relativeDirPath: string) => boolean,
  policy?: import("./workers/scanTypes.js").ScanPolicy,
): Promise<string[]> {
  const ledger = store().getAll();
  const positions = loadPositions();
  const now = Date.now();
  const unsynced: Array<{ path: string; mtimeMs: number }> = [];
  for (const root of typeof baseDir === "string" ? [baseDir] : baseDir) await walkFiles(
    root,
    {
      dirFilter,
      policy,
      observeCwd: !!policy && !!includeFile,
      fileFilter: (rel) => rel.endsWith(".jsonl") && (!!policy || !includeFile || includeFile(path.join(root, rel))),
    },
    (f) => {
      if ((!includeFile || includeFile(f.path, f)) && isUnsynced(f.path, f.stat, now, maxAgeMs, ledger, positions)) unsynced.push({ path: f.path, mtimeMs: f.stat.mtimeMs });
    },
  );
  // Newest first across every root: after a restart somebody waits on the session that wrote last
  // (a landing on its reviewer's answer, a sender on its message), and a slow
  // backlog of 91 older files kept one review unread for 18 minutes (2027-01-02).
  return unsynced.sort((a, b) => b.mtimeMs - a.mtimeMs).map((f) => f.path);
}
