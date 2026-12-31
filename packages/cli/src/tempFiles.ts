/**
 * Where the CLI puts the scratch files it hands back to an agent.
 *
 * A screenshot used to land in `os.tmpdir()/cast-shot-<ts>.png` at the default
 * umask, and nothing ever deleted it. On a shared machine that means every
 * other account can read whatever the page was showing — the human's mail,
 * their dashboards, a signed-in admin panel — and the pile grows for as long
 * as the machine lives. Shots go into a 0700 directory under the CLI state
 * directory, each file at 0600, and a write sweeps entries past their kind's age.
 *
 * The sweep hides behind a marker file: agents take screenshots in loops, and
 * a directory scan per shot would be a synchronous cost on the hot path.
 *
 * Shared on purpose — `cast browser shot` and `cast computer` write the same
 * kind of file and must not disagree about who can read it (ct-49556).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastDir } from "./codecastDir.js";
import { mayDelete } from "./workspace/recordHold.js";

/** How long a scratch file survives before a sweep removes it. */
export const TEMP_TTL_MS = 24 * 60 * 60 * 1000;

/** What a conversation or an agent may come back to stays longer than a day. */
const TTL_BY_KIND: Record<string, number> = {
  "codecast/images": 30 * TEMP_TTL_MS,
  "codecast/files": 30 * TEMP_TTL_MS,
  agents: 30 * TEMP_TTL_MS,
  tasks: 30 * TEMP_TTL_MS,
  level: 30 * TEMP_TTL_MS,
  "history-priorities": 30 * TEMP_TTL_MS,
};

/** How often a sweep is worth running, however many files are written. */
export const TEMP_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** The marker whose mtime says when this directory was last swept. */
export const TEMP_SWEEP_MARKER = ".last-sweep";

/** Mode for a scratch file: readable by its owner and nobody else. */
export const TEMP_FILE_MODE = 0o600;

const tempRoot = (): string => path.join(codecastDir(), "tmp");

/** How long what lies in the scratch directory `dir` is kept. */
export const tempTtlMs = (dir: string): number => TTL_BY_KIND[path.relative(tempRoot(), dir).split(path.sep).join("/")] ?? TEMP_TTL_MS;

/**
 * The 0700 directory for one kind of scratch file ("shots", "computer", …),
 * created if it is missing and verified to be ours before anything is written
 * into it. Throws when the path is a symlink or belongs to another user —
 * both are how a shared /tmp turns a screenshot into somebody else's file.
 */
export function agentTempDir(kind: string): string {
  const dir = path.join(tempRoot(), kind);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`the scratch path ${dir} is not a directory`);
  if (process.getuid && st.uid !== process.getuid()) {
    throw new Error(`the scratch directory ${dir} belongs to another user`);
  }
  fs.chmodSync(dir, 0o700);
  return dir;
}

/** Write a scratch file whose name stays the same, for this user alone, and return its path. Sweeps its folder first. */
export function writeAgentTempFile(kind: string, name: string, body: string, mode = TEMP_FILE_MODE): string {
  const file = path.join(sweptTempDir(kind), name);
  fs.writeFileSync(file, body, { mode });
  return file;
}

/** agentTempDir, swept of what is past its age. For what is written by a name of its own rather than through agentTempPath. */
export function sweptTempDir(kind: string): string {
  const dir = agentTempDir(kind);
  try {
    sweepTempDir(dir);
  } catch {
    // Best effort: what is about to be written matters more than what is old.
  }
  return dir;
}

/** Whether this scratch file is still here to be used again. Its age starts over, so the next sweep leaves it to whoever was just given it; a held one is left as it is. */
export function reuseTempFile(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  try {
    if (mayDelete(file)) fs.utimesSync(file, new Date(), new Date());
  } catch {
    // Best effort: another user's or a read-only file keeps its age.
  }
  return true;
}

/**
 * Whether `file`, or anything inside it, was written or arrived here since `cutoff`. A folder's own time says nothing
 * of a file written inside it, and a file copied here can bring its old time along, so the later of the two counts.
 */
function touchedSince(file: string, cutoff: number): boolean {
  const st = fs.lstatSync(file);
  if (Math.max(st.mtimeMs, st.ctimeMs) >= cutoff) return true;
  return st.isDirectory() && fs.readdirSync(file).some((name) => touchedSince(path.join(file, name), cutoff));
}

/**
 * Delete scratch files older than the TTL, at most once per interval, and none that is held.
 *
 * Returns how many files went, so a caller (or a test) can tell a real sweep
 * from a skipped one — a skip returns 0 the same way an empty directory does,
 * which is why the marker is checked separately in tests.
 */
export function sweepTempDir(
  dir: string,
  o: { now?: number; ttlMs?: number; intervalMs?: number } = {},
): number {
  const now = o.now ?? Date.now();
  const ttl = o.ttlMs ?? tempTtlMs(dir);
  const marker = path.join(dir, TEMP_SWEEP_MARKER);
  try {
    if (fs.statSync(marker).mtimeMs > now - (o.intervalMs ?? TEMP_SWEEP_INTERVAL_MS)) return 0;
  } catch {
    // No marker, or one we cannot read: this process should sweep.
  }

  // Asked for each entry again below: a hold can come while this runs. Asked here first, a held machine is not scanned.
  if (!mayDelete(dir)) return 0;

  let removed = 0;
  const cutoff = now - ttl;
  for (const entry of fs.readdirSync(dir)) {
    if (entry === TEMP_SWEEP_MARKER) continue;
    const file = path.join(dir, entry);
    try {
      if (touchedSince(file, cutoff) || !mayDelete(file)) continue;
      fs.rmSync(file, { force: true, recursive: true });
      removed++;
    } catch {
      // Best effort: a file another process just took is not our problem, and
      // a screenshot must never fail because the cleanup raced.
    }
  }
  try {
    fs.writeFileSync(marker, `${now}\n`, { mode: TEMP_FILE_MODE });
    fs.utimesSync(marker, new Date(now), new Date(now));
  } catch {
    // Best effort: a marker we could not write only costs an extra scan.
  }
  return removed;
}

/**
 * A path for a new scratch file of this kind, with the directory prepared and
 * swept. `stem` names what the file is; the extension comes with it.
 */
export function agentTempPath(kind: string, stem: string): string {
  const dir = agentTempDir(kind);
  sweepTempDir(dir);
  return path.join(dir, stem.replace(/[^A-Za-z0-9._-]/g, "_"));
}

/**
 * Make a file owner-only. Used after a helper we do not control writes it —
 * the browser engine writes its own screenshots, so the mode has to be set
 * afterwards rather than at creation.
 */
export function secureTempFile(file: string): void {
  try {
    fs.chmodSync(file, TEMP_FILE_MODE);
  } catch {
    // Best effort: a file on a filesystem without modes still gets written.
  }
}
