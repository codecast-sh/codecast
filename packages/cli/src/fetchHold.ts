/**
 * Whether anything may be fetched into a repository in the background. A fetch writes the git directory every worktree
 * of the repository shares, so the host's never-touch list (workspace/treePolicy.ts) holds it when it covers the
 * checkout, the main checkout, the git directory or any other worktree of the repository. A list that cannot be read
 * holds every repository, and so does a machine kept for its records (holdMachineBy).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fetchRemote, gitCommonDir, waitAtMost } from "./gitFetch.js";
import { gitEnvFor } from "./gitIdentity.js";
import { heldAmong, readTreePolicy } from "./workspace/treePolicy.js";

let machineHeld: () => Promise<string | null> = async () => null;

/** The daemon says here how it knows that its whole machine is kept for its records (ownReservation.ts). */
export function holdMachineBy(ask: () => Promise<string | null>): void {
  machineHeld = ask;
}

/** Why nothing is fetched into the repository of `root`, whose git directory is `dir` (gitFetch.ts gitCommonDir); null when it may be. */
export async function repoHeld(root: string, dir: string): Promise<string | null> {
  const policy = readTreePolicy();
  const byPath = "hold" in policy && !policy.hold.host && policy.hold.paths.length > 0;
  const admin = path.join(dir, "worktrees");
  const linked = await Promise.all((byPath ? await fs.promises.readdir(admin).catch(() => [] as string[]) : []).map(async (name) => {
    const at = (await fs.promises.readFile(path.join(admin, name, "gitdir"), "utf-8").catch(() => "")).trim();
    return at ? path.dirname(path.resolve(path.join(admin, name), at)) : null;
  }));
  return heldAmong([root, dir, ...(path.basename(dir) === ".git" ? [path.dirname(dir)] : []), ...linked.filter((t) => t !== null)]) ?? (await machineHeld());
}

/** Fetch origin for a check that runs by itself, waited for 10 s. A held repository gets none, and a slower fetch goes on without the check. */
export async function fetchForCheck(cwd: string): Promise<void> {
  const dir = await gitCommonDir(cwd);
  if (dir) await waitAtMost(fetchRemote(cwd, ["origin", "--quiet"], { env: gitEnvFor(cwd), stop: () => repoHeld(cwd, dir) }), 10_000);
}
