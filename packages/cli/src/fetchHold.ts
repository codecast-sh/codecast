/** The background fetches' one question, whether anything may be fetched into a repository now, and the fetch a check makes for itself. */

import { fetchRemote, gitCommonDir, NO_CLEANUP, waitAtMost } from "./gitFetch.js";
import { gitEnvFor } from "./gitIdentity.js";
import { planPrune } from "./workspace/goneNames.js";
import { fetchHold, noteHoldSeen } from "./workspace/ownReservation.js";

/** Why nothing is fetched into the repository of `root`, whose git directory is `dir` (gitFetch.ts gitCommonDir); null when it may be. A hold found is recorded, for the first prune after it. */
export async function repoHeld(root: string, dir: string): Promise<string | null> {
  const hold = await fetchHold(root, dir);
  if (hold) noteHoldSeen(hold.kind, dir);
  return hold?.why ?? null;
}

/** Fetch origin for a check that runs by itself, waited for 10 s. A held repository gets none, and a slower fetch goes on without the check. */
export async function fetchForCheck(cwd: string): Promise<void> {
  const dir = await gitCommonDir(cwd);
  if (!dir || (await repoHeld(cwd, dir))) return;
  // The git sweep saves the names a hold kept (workspace/goneNames.ts); until it has, git's clean-up stays off here too.
  const plan = await planPrune(cwd, dir, { log: () => {}, ask: false });
  const run = fetchRemote(cwd, ["origin", "--quiet"], { env: gitEnvFor(cwd), stop: () => repoHeld(cwd, dir), config: plan.saved ? [] : NO_CLEANUP });
  await waitAtMost(run.then((res) => (res.stopped ? undefined : plan.after())), 10_000);
}
