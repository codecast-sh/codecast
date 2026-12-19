// The two marks that keep the models probe (opencodeProfileModels.ts) and a launch off one login at the same time.
// Two OpenCode processes on one login race to refresh its token, and the probe runs for up to 30 seconds.
//   - The probe marker: a file in the profile's dir the probe creates exclusively before it runs OpenCode and removes
//     when it ends, however it ends. A launch waits for it to clear. A marker is stale, and ignored, when its writer
//     is gone (the pid is dead) or it is older than the recheck, the probe's timeout and a margin
//     (the probe rewrites the marker's time just before it starts OpenCode, so a run is judged by its own age).
//   - The launch note: when a launch last prepared the profile. The probe skips a profile a launch just started in, for
//     the moment before that launch's process shows in the process list.
// Starts no process. A launch with no marker costs one stat.

import * as fs from "fs";
import * as path from "path";
import { opencodeProfileDirs } from "./opencodeProfileEnv.js";

/** The most a probe's OpenCode may run before it is killed. */
export const PROBE_TIMEOUT_MS = 30_000;
/** The most the process-list recheck may take between taking the marker and starting OpenCode (its own timeout). */
export const PROBE_LIVENESS_BUDGET_MS = 10_000;
/** A marker older than this is ignored: the recheck, the probe's timeout, then the time to kill the child and clean up. */
export const PROBE_MARKER_STALE_MS = PROBE_LIVENESS_BUDGET_MS + PROBE_TIMEOUT_MS + 15_000;
/** A launch this recent keeps the probe off its profile. */
export const LAUNCH_NOTE_GRACE_MS = 60_000;
const POLL_MS = 100;

export type MarkerDeps = {
  now?: () => number;
  /** Whether a process with this pid exists. */
  alive?: (pid: number) => boolean;
  /** Resolves after `ms`. */
  sleep?: (ms: number) => Promise<void>;
  /** The age past which a marker is ignored. */
  staleMs?: number;
};

const probeMarkerPath = (id: string): string => path.join(opencodeProfileDirs(id).dir, "models-probe.marker");
const launchNotePath = (id: string): string => path.join(opencodeProfileDirs(id).dir, "launch.note");

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** True when the marker at `file` no longer guards anything: its writer is dead or it is older than `staleMs`.
 *  A marker that cannot be read yet (its writer is between creating and filling it) is judged by its file time. */
function isStale(file: string, deps: MarkerDeps): boolean {
  const now = (deps.now ?? Date.now)();
  const staleMs = deps.staleMs ?? PROBE_MARKER_STALE_MS;
  let at: number | undefined;
  let pid: number | undefined;
  try {
    const body = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown; at?: unknown };
    if (typeof body.at === "number") at = body.at;
    if (typeof body.pid === "number") pid = body.pid;
  } catch {}
  if (at === undefined) {
    try {
      at = fs.statSync(file).mtimeMs;
    } catch {
      return false; // gone while we looked: nothing to wait for, nothing to remove
    }
  }
  if (Math.abs(now - at) > staleMs) return true;
  return pid !== undefined && !(deps.alive ?? pidAlive)(pid);
}

const removeQuietly = (file: string): void => {
  try {
    fs.unlinkSync(file);
  } catch {}
};

export type ProbeMarker = {
  /** Rewrites the marker's time to now. The probe calls it just before it starts OpenCode, so the marker is as young
   *  as the run it guards however long the steps before it took. */
  refresh(): void;
  /** Removes the marker, when it is still ours. */
  release(): void;
};

/** Takes the profile's probe marker, or returns null when something else holds it (a live marker) or the profile's dir
 *  cannot take one, so a probe never runs unmarked. */
export function holdProbeMarker(id: string, deps: MarkerDeps = {}): ProbeMarker | null {
  const file = probeMarkerPath(id);
  const now = deps.now ?? Date.now;
  const bodyAt = (): string => JSON.stringify({ pid: process.pid, at: now() });
  for (let attempt = 0; attempt < 2; attempt++) {
    let body = bodyAt();
    try {
      fs.writeFileSync(file, body, { flag: "wx", mode: 0o600 });
      // Only our own marker, by its latest body: one that went stale and was taken over is not ours to touch.
      const ours = (): boolean => {
        try {
          return fs.readFileSync(file, "utf8") === body;
        } catch {
          return false;
        }
      };
      return {
        refresh: () => {
          if (!ours()) return;
          const next = bodyAt();
          try {
            fs.writeFileSync(file, next, { mode: 0o600 });
            body = next;
          } catch {}
        },
        release: () => {
          try {
            if (ours()) fs.unlinkSync(file);
          } catch {}
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST" || !isStale(file, deps)) return null;
      removeQuietly(file);
    }
  }
  return null;
}

/** Resolves once no probe marker holds the profile: at once when there is none (a stat), after the probe ends, or
 *  after `maxWaitMs` (the probe's own bound) when a marker will not clear. A stale marker is removed, not waited on. */
export async function waitForProbeMarker(id: string, deps: MarkerDeps & { maxWaitMs?: number } = {}): Promise<void> {
  const file = probeMarkerPath(id);
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxWaitMs = deps.maxWaitMs ?? PROBE_MARKER_STALE_MS;
  const started = now();
  for (;;) {
    if (!fs.existsSync(file)) return;
    if (isStale(file, deps)) {
      removeQuietly(file);
      return;
    }
    if (now() - started >= maxWaitMs) return;
    await sleep(POLL_MS);
  }
}

/** Records that a launch is preparing the profile now. Best effort: a note that cannot be written only costs the
 *  probe's recheck. */
export function noteProfileLaunch(id: string, now: number = Date.now()): void {
  try {
    fs.writeFileSync(launchNotePath(id), String(now), { mode: 0o600 });
  } catch {}
}

/** When a launch last prepared the profile, or null when none left a note. */
export function launchNoteAt(id: string): number | null {
  try {
    const at = Number(fs.readFileSync(launchNotePath(id), "utf8"));
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

/** True when a launch prepared the profile within the grace period. */
export function launchedRecently(id: string, now: number = Date.now()): boolean {
  const at = launchNoteAt(id);
  return at !== null && Math.abs(now - at) < LAUNCH_NOTE_GRACE_MS;
}
