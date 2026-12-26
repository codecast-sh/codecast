// The file `cast repo lease --token-file` keeps its place in line in, held by one live call at a time.
//
// The token is in the file from before the call's first ask until its turn comes, so a call killed while it waits
// (SIGKILL runs no handler) has left what the next one needs to ask again in the same place. A token is one place, so
// two live calls must never ask with it: a lock beside the file (`<file>.lock`, stamped with the call's pid) names the
// call that has it. A second call waits for the first to end. If the first ended still in line (killed, stopped, its
// --wait run out), the file is as it was, and the second goes on in that place. If the first got its turn, the file
// has gone or changed, and the second is refused: the command ran, or is running, once already.

import * as fs from "node:fs";
import * as path from "node:path";
import { acquireFileLock } from "../lockFile.js";
import { spawnSync } from "../proc.js";
import { keepPlaceIn, readKeptPlace } from "./repoLease.js";

export type PlaceFile = {
  /** The token an earlier call left, to ask again with. */
  kept?: string;
  /** Keep `token` for the next call; throws when the file cannot be written. */
  keep: (token: string) => void;
  /** Whether the file is still there: a caller that has no more use for the place deletes it. */
  standing: () => boolean;
  /** The place is used or given up: the next call joins at the back. */
  drop: () => void;
  /** Let the next call have the file. */
  release: () => void;
};

const LOOK_MS = 1000;
/** A pid's process that started this long after the lock was stamped is another process: `ps` counts whole seconds. */
const START_SLACK_SEC = 5;

/** The token file as it stands, told apart from one written since. Null when there is none. */
const identity = (file: string) => { try { const s = fs.statSync(file); return `${s.ino}:${s.mtimeMs}`; } catch { return null; } };

/** Whether the pid a killed call left in its lock now belongs to a process that started after the lock was taken. */
async function pidReused(stamp: string): Promise<boolean> {
  try {
    const { processStartSecFromEtime } = await import("../sessionProcessMatcher.js");
    const { pid, at } = JSON.parse(stamp) as { pid: number; at: number };
    const etime = (spawnSync("ps", ["-o", "etime=", "-p", String(pid)], { encoding: "utf-8" }).stdout ?? "").trim();
    const started = processStartSecFromEtime(etime, Date.now());
    return started !== null && started > at / 1000 + START_SLACK_SEC;
  } catch { return false; }
}

/** Take the token file for this call, waiting up to `waitMs` for another live call to end. Null when `signal` stopped it. */
export async function holdPlaceFile(file: string, o: { log: (line: string) => void; signal?: AbortSignal; waitMs?: number; lookMs?: number }): Promise<PlaceFile | null> {
  const lock = `${file}.lock`;
  const drop = () => fs.rmSync(file, { force: true });
  const standing = () => fs.existsSync(file);
  // No folder to keep it in: the call runs as one without a kept place, and says so when it cannot write.
  if (!fs.existsSync(path.dirname(path.resolve(file)))) return { keep: (token) => keepPlaceIn(file, { token }), standing, drop, release: () => {} };
  const started = Date.now();
  let contended: { before: string; pid: unknown } | null = null;
  let judged = "";
  for (let unwritable = 0; ;) {
    if (o.signal?.aborted) return null;
    let failed: unknown;
    // Never stale by age: a call may wait, then run its command, for hours. A dead call's lock is taken at once.
    const release = await acquireFileLock(lock, { waitMs: 0, staleMs: Number.POSITIVE_INFINITY, signals: false, what: "cast repo lease" }).catch((err) => { failed = err; return null; });
    const usedUp = () => new Error(`another \`cast repo lease\` (pid ${contended?.pid ?? "unknown"}) had ${file} and got its turn, so this one runs nothing; run it again if there is more to do`);
    if (release) {
      if (contended && identity(file) !== contended.before) { release(); throw usedUp(); }
      const kept = readKeptPlace(file);
      return { ...(kept ? { kept } : {}), keep: (token) => keepPlaceIn(file, { token }), standing, drop, release };
    }
    let stamp = "";
    try { stamp = fs.readFileSync(lock, "utf-8"); } catch { /* released since, or never created */ }
    if (!stamp) {
      // Gone each time we look: the lock cannot be made here, so no call can keep a place here either.
      if (++unwritable >= 3 && !fs.existsSync(lock)) return { keep: () => { throw failed; }, standing, drop, release: () => {} };
    } else {
      unwritable = 0;
      if (stamp !== judged) {
        judged = stamp;
        if (await pidReused(stamp)) {
          if (fs.existsSync(lock) && fs.readFileSync(lock, "utf-8") === stamp) fs.rmSync(lock, { force: true });
          continue;
        }
      }
      let pid: unknown;
      try { pid = JSON.parse(stamp).pid; } catch { /* mid-write */ }
      const now = identity(file);
      if (!contended) {
        contended = { before: now ?? "", pid };
        if (now) o.log(`another \`cast repo lease\` (pid ${pid}) is waiting in the place ${file} keeps; this one goes on in that place if it stops`);
      }
      if (now !== contended.before) throw usedUp();
      if (o.waitMs !== undefined && Date.now() - started >= o.waitMs) throw new Error(`still waiting for the lease after ${Math.round((Date.now() - started) / 60_000)}m: another \`cast repo lease\` (pid ${pid}) waits in the place ${file} keeps`);
    }
    await new Promise<void>((res) => {
      const done = () => { clearTimeout(t); o.signal?.removeEventListener("abort", done); res(); };
      const t = setTimeout(done, o.lookMs ?? LOOK_MS);
      o.signal?.addEventListener("abort", done, { once: true });
    });
  }
}
