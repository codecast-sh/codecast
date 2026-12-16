// A deploy's Send, held on this machine while it runs, so the daemon does not restart under it. On Dec 16 Union's
// dp-6075 was in Send on intern-box-m4pro when the daemon force-updated itself to 1.1.442 and restarted: the runner
// died before deploy.sh dispatched anything, the resume refused Send (SEND_NOT_RESUMED), and production sat 75 minutes.
// The send step (`cast line deploy step send`) holds a pid file for as long as it runs; every path that installs a new
// binary or restarts the daemon onto one asks restartWaitsForSends first. A leaf: the daemon and its watchdog read it.

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";
import { claimPidFile, pidFileClaim } from "./workflow/runResume.js";

const SEND_SUFFIX = ".send.pid";

/**
 * How long one Send holds restarts off at most, from when it began. The Send station times out at 90 minutes; past
 * this a claim is a hung process or a reused pid, and a required update must not wait on it for good.
 */
export const SEND_RESTART_HOLD_MAX_MS = 2 * 60 * 60_000;

/** The pid file a deploy's running Send holds on this machine. */
export const deploySendPidFile = (deploy: string): string => codecastPath("line-deploys", `${deploy}${SEND_SUFFIX}`);

/** Hold `deploy`'s Send on this machine until `release` (or this process's exit). */
export function holdDeploySend(deploy: string): { release: () => void } {
  const claim = claimPidFile(deploySendPidFile(deploy));
  return "release" in claim ? claim : { release: () => {} };
}

/** The deploys whose Send a live process on this machine holds, by short id: within the cap, and past it. */
export function deploySendsRunning(dir: string = codecastPath("line-deploys"), now = Date.now()): { held: string[]; expired: string[] } {
  const out = { held: [] as string[], expired: [] as string[] };
  let files: string[];
  try { files = fs.readdirSync(dir).sort(); } catch { return out; }
  for (const f of files) {
    const claim = f.endsWith(SEND_SUFFIX) ? pidFileClaim(path.join(dir, f)) : null;
    if (claim) (claim.at > now - SEND_RESTART_HOLD_MAX_MS ? out.held : out.expired).push(f.slice(0, -SEND_SUFFIX.length));
  }
  return out;
}

const said = new Map<string, string>();

/**
 * Whether `what` (an install, a restart onto a new binary) waits because a deploy's Send runs here. Says so, and says
 * when a Send past the cap stops holding it, once for each change in what holds it.
 */
export function restartWaitsForSends(what: string, log: (line: string) => void, dir?: string, now?: number): boolean {
  const { held, expired } = deploySendsRunning(dir, now);
  const key = `${held.join(",")}|${expired.join(",")}`;
  if (said.get(what) !== key) {
    said.set(what, key);
    if (expired.length) log(`[UPDATE] the deploy Send of ${expired.join(", ")} has run past ${SEND_RESTART_HOLD_MAX_MS / 3_600_000} h; ${what} no longer waits on it`);
    if (held.length) log(`[UPDATE] ${what} waits for the deploy Send running here (${held.join(", ")}) to end`);
  }
  return held.length > 0;
}
