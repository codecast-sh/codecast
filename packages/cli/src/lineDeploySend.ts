// A deploy's Send, held on this machine while it runs, so the daemon does not restart under it. On Dec 16 Union's
// dp-6075 was in Send on intern-box-m4pro when the daemon force-updated itself to 1.1.442 and restarted: the runner
// died before deploy.sh dispatched anything, the resume refused Send (SEND_NOT_RESUMED), and production sat 75 minutes.
// The send step (`cast line deploy step send`) holds a pid file for as long as it runs; checkForForcedUpdate waits
// while any such file is held by a live process. A leaf: the daemon reads it on its update check.

import * as fs from "node:fs";
import * as path from "node:path";
import { codecastPath } from "./codecastDir.js";
import { claimPidFile, pidFileClaim } from "./workflow/runResume.js";

const SEND_SUFFIX = ".send.pid";

/** The pid file a deploy's running Send holds on this machine. */
export const deploySendPidFile = (deploy: string): string => codecastPath("line-deploys", `${deploy}${SEND_SUFFIX}`);

/** Hold `deploy`'s Send on this machine until `release` (or this process's exit). */
export function holdDeploySend(deploy: string): { release: () => void } {
  const claim = claimPidFile(deploySendPidFile(deploy));
  return "release" in claim ? claim : { release: () => {} };
}

/** The deploys whose Send a live process on this machine is running, by short id. */
export function deploySendsRunning(dir: string = codecastPath("line-deploys")): string[] {
  let files: string[];
  try { files = fs.readdirSync(dir); } catch { return []; }
  return files
    .filter((f) => f.endsWith(SEND_SUFFIX) && pidFileClaim(path.join(dir, f)))
    .map((f) => f.slice(0, -SEND_SUFFIX.length))
    .sort();
}
